/**
 * CRM handlers — sales-cycle tools on top of the Service Layer:
 *   b1_crm_create_lead, b1_crm_log_activity, b1_crm_create_opportunity,
 *   b1_crm_update_opportunity, b1_crm_partner_overview, b1_crm_pipeline.
 *
 * Every write goes through the same human confirmation (elicitation) and audit
 * trail as the rest of the server. Reads that select fields flagged as personal
 * data in B1 ask for the same sensitive-read confirmation as b1_read.
 */

import { AuditLogger } from '../loggers/audit-logger.js';
import { getRequestContext } from '../utils/request-context.js';
import { requireSensitiveReadConfirmation, requireWriteConfirmation } from './b1-elicitation.js';
import { WorkflowContext } from './b1-workflow-handlers.js';

const auditLogger = new AuditLogger('b1-crm');

type Row = Record<string, unknown>;
type ToolResult = {
    content: { type: 'text'; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
};

export const ACTIVITY_TYPES = {
    call: 'cn_Conversation',
    meeting: 'cn_Meeting',
    task: 'cn_Task',
    note: 'cn_Note',
    email: 'cn_Email',
    other: 'cn_Other'
} as const;
export type ActivityKind = keyof typeof ACTIVITY_TYPES;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** OData string literal: wraps in quotes and doubles embedded quotes. */
export function odataString(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

function today(): string {
    return new Date().toISOString().slice(0, 10);
}

function isIsoDate(value: unknown): value is string {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function normalizeTime(value: unknown): string | undefined {
    if (typeof value !== 'string' || !value) return undefined;
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
    if (!m) throw new Error(`Invalid time '${value}'. Use HH:MM (24h).`);
    return `${m[1].padStart(2, '0')}:${m[2]}:${m[3] ?? '00'}`;
}

function addMinutes(time: string, minutes: number): string {
    const [h, m] = time.split(':').map(Number);
    const total = Math.min(h * 60 + m + minutes, 23 * 60 + 59);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00`;
}

function dateOnly(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value.slice(0, 10) : undefined;
}

function num(value: unknown): number {
    return typeof value === 'number' ? value : Number(value ?? 0) || 0;
}

function ok(text: string, structuredContent: Record<string, unknown>): ToolResult {
    return { content: [{ type: 'text', text }], structuredContent };
}

/** Plain-language hints for Service Layer errors that come from company setup, not from the request. */
const ERROR_HINTS: [RegExp, string][] = [
    [/Update the exchange rate/i, "The company has no exchange rate for today. Ask the user to enter today's rates in SAP Business One (Exchange Rates and Indexes) and try again."],
    [/AttendUser|User does not exist/i, 'The activity needs a valid SAP Business One user as owner. Pass handledBy with a Users.InternalKey (find it with b1_read on Users).'],
    [/RFC is missing|Federal Tax ID/i, 'This localization requires a tax ID on business partners. Pass taxId.']
];

export function fail(error: unknown): ToolResult {
    const message = error instanceof Error ? error.message : String(error);
    const hint = ERROR_HINTS.find(([pattern]) => pattern.test(message))?.[1];
    return {
        content: [{ type: 'text', text: `ERROR: ${message}${hint ? `\n\nHint: ${hint}` : ''}` }],
        isError: true
    };
}

async function servicePath(ctx: WorkflowContext): Promise<string> {
    const services = await ctx.discoveryService.getDiscoveredServices(ctx.companyId, ctx.sapClient.getB1Client());
    const service = services.find(s => s.id === 'B1_SERVICE_LAYER');
    if (!service) throw new Error('SAP B1 Service Layer not initialized.');
    return service.url;
}

async function list(ctx: WorkflowContext, path: string, entitySet: string, query: { $filter?: string; $select?: string; $orderby?: string; $top?: number; $skip?: number }): Promise<Row[]> {
    const response = await ctx.sapClient.readEntitySet(path, entitySet, query);
    const data = response.data as { value?: Row[] } | null;
    return Array.isArray(data?.value) ? data.value : [];
}

async function readOne(ctx: WorkflowContext, path: string, entitySet: string, key: string | number, select?: string): Promise<Row | undefined> {
    try {
        const response = await ctx.sapClient.readEntity(path, entitySet, key, false, select ? { $select: select } : undefined);
        return (response.data as Row) ?? undefined;
    } catch (error) {
        if (/B1 API Error 404/.test(String(error instanceof Error ? error.message : error))) return undefined;
        throw error;
    }
}

/** Names of the given fields that B1 flags as personal data for the entity (empty if metadata is unavailable). */
async function personalFields(ctx: WorkflowContext, entityName: string, fields: readonly string[]): Promise<string[]> {
    const manager = ctx.discoveryService.getB1MetadataManager(ctx.companyId);
    if (!manager) return [];
    try {
        const schema = await manager.getEntitySchema(entityName);
        const wanted = new Set(fields.map(f => f.toLowerCase()));
        return Array.from(schema.properties.values())
            .filter(p => p.isPersonalField && wanted.has(p.name.toLowerCase()))
            .map(p => p.name)
            .sort();
    } catch {
        return [];
    }
}

/** Same gate as b1_read: selecting personal-data fields needs the user's confirmation. */
async function confirmSensitiveRead(ctx: WorkflowContext, entityName: string, fields: readonly string[]): Promise<void> {
    const selectedPersonalFields = await personalFields(ctx, entityName, fields);
    if (selectedPersonalFields.length === 0) return;
    await requireSensitiveReadConfirmation({
        requestContext: ctx.mcpRequestContext,
        entityName,
        selectString: fields.join(','),
        selectedPersonalFields
    });
    const rc = getRequestContext();
    auditLogger.record({
        event: 'SensitiveReadConfirmationApproved',
        category: 'Authorization',
        subCategory: 'Context',
        outcome: 'info',
        userName: rc?.userName,
        companyId: rc?.companyId,
        sourceIp: rc?.sourceIp,
        message: `read ${entityName} personal fields confirmation approved`,
        details: { entityName, selectedPersonalFields, confirmationType: 'mcp-elicitation' }
    });
}

async function confirmWrite(
    ctx: WorkflowContext,
    operation: 'create' | 'update',
    entityName: string,
    summaryLines: string[],
    parameters: Row,
    auditDetails: Row
): Promise<void> {
    await requireWriteConfirmation({
        requestContext: ctx.mcpRequestContext,
        operation,
        entityName,
        summaryLines,
        parameters,
        personalFieldNames: await personalFields(ctx, entityName, Object.keys(parameters))
    });
    const rc = getRequestContext();
    auditLogger.record({
        event: 'WriteConfirmationApproved',
        category: 'DataModification',
        subCategory: operation === 'create' ? 'Create' : 'Update',
        outcome: 'info',
        userName: rc?.userName,
        companyId: rc?.companyId,
        sourceIp: rc?.sourceIp,
        message: `${operation} ${entityName} confirmation approved`,
        details: { entityName, ...auditDetails, confirmationType: 'mcp-elicitation' }
    });
}

function compact(obj: Row): Row {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

async function requirePartner(ctx: WorkflowContext, path: string, cardCode: string): Promise<Row> {
    const bp = await readOne(ctx, path, 'BusinessPartners', cardCode, 'CardCode,CardName,CardType,SalesPersonCode');
    if (!bp) throw new Error(`Business partner '${cardCode}' not found. Use b1_crm_create_lead or b1_read on BusinessPartners first.`);
    return bp;
}

interface Stage { stageKey: number; sequence: number; name: string; percentage: number }

async function salesStages(ctx: WorkflowContext, path: string): Promise<Stage[]> {
    const rows = await list(ctx, path, 'SalesStages', {
        $select: 'SequenceNo,Name,Stageno,ClosingPercentage,Cancelled,IsSales',
        $orderby: 'Stageno'
    });
    return rows
        .filter(r => r.Cancelled !== 'tYES' && r.IsSales !== 'tNO')
        .map(r => ({ stageKey: num(r.SequenceNo), sequence: num(r.Stageno), name: String(r.Name ?? ''), percentage: num(r.ClosingPercentage) }))
        .sort((a, b) => a.sequence - b.sequence);
}

const NO_STAGES = 'No sales stages are defined in this company. Define them in SAP Business One under Administration > Setup > Sales Opportunities > Sales Stages, then try again.';

/**
 * Leads share the customer numbering series (object 2, subtype C). Returns the default
 * series when it is automatic; otherwise explains which automatic series exist.
 */
async function defaultLeadSeries(ctx: WorkflowContext, path: string): Promise<number> {
    const params = { DocumentTypeParams: { Document: '2', DocumentSubType: 'C' } };
    const def = (await ctx.sapClient.dispatchRequest({ method: 'POST', url: `${path}SeriesService_GetDefaultSeries`, data: params })).data as Row | null;
    if (def && def.IsManual !== 'tYES' && num(def.Series) > 0) return num(def.Series);
    const all = (await ctx.sapClient.dispatchRequest({ method: 'POST', url: `${path}SeriesService_GetDocumentSeries`, data: params })).data as { value?: Row[] } | null;
    const automatic = (all?.value ?? []).filter(s => s.IsManual !== 'tYES' && s.Locked !== 'tYES');
    if (automatic.length === 0) throw new Error('The default business partner series is manual and no automatic series exists. Pass cardCode.');
    throw new Error(`The default business partner series is manual. Pass cardCode, or series with one of: ${automatic.map(s => `${s.Series} (${s.Name}${s.Prefix ? `, prefix ${s.Prefix}` : ''})`).join(', ')}.`);
}

// ---------------------------------------------------------------------------
// b1_crm_create_lead
// ---------------------------------------------------------------------------

export async function createLead(args: Row, ctx: WorkflowContext): Promise<ToolResult> {
    try {
        const cardName = String(args.cardName ?? '').trim();
        if (!cardName) throw new Error('cardName is required.');
        const email = (args.email as string | undefined)?.trim();
        const phone = (args.phone as string | undefined)?.trim();
        const path = await servicePath(ctx);

        if (args.skipDuplicateCheck !== true) {
            const conditions = [`contains(CardName, ${odataString(cardName)})`];
            if (email) conditions.push(`EmailAddress eq ${odataString(email)}`);
            if (phone) conditions.push(`Phone1 eq ${odataString(phone)}`);
            const duplicates = await list(ctx, path, 'BusinessPartners', {
                $select: 'CardCode,CardName,CardType',
                $filter: conditions.join(' or '),
                $top: 10
            });
            if (duplicates.length > 0) {
                let text = `POSSIBLE DUPLICATES: ${duplicates.length} business partner(s) already match this name, e-mail or phone. Nothing was created.\n\n`;
                for (const d of duplicates) text += `  - ${d.CardCode} | ${d.CardName} | ${d.CardType}\n`;
                text += `\nUse one of these CardCodes, or call again with skipDuplicateCheck=true to create the lead anyway.`;
                return ok(text, { created: false, duplicates });
            }
        }

        let series = args.series as number | undefined;
        const cardCode = (args.cardCode as string | undefined)?.trim();
        if (!cardCode && series === undefined) {
            series = await defaultLeadSeries(ctx, path);
        }

        const contact = args.contact as Row | undefined;
        const body = compact({
            CardCode: cardCode,
            Series: cardCode ? undefined : series,
            CardName: cardName,
            CardType: 'cLid',
            Phone1: phone,
            Cellular: args.mobile,
            EmailAddress: email,
            Country: args.country,
            FederalTaxID: args.taxId,
            Website: args.website,
            SalesPersonCode: args.salesPersonCode,
            FreeText: args.notes,
            ContactEmployees: contact?.name
                ? [compact({ Name: contact.name, Phone1: contact.phone, E_Mail: contact.email, Position: contact.position })]
                : undefined
        });

        await confirmWrite(ctx, 'create', 'BusinessPartners',
            [`New lead: ${cardName}`, `CardCode: ${cardCode ?? `next number of series ${series}`}`],
            body, { cardName, hasContact: !!contact?.name });

        const response = await ctx.sapClient.createEntity(path, 'BusinessPartners', body);
        const created = response.data as Row;
        return ok(
            `SUCCESS: Lead created\n  - CardCode: ${created.CardCode}\n  - CardName: ${created.CardName}`,
            { created: true, cardCode: created.CardCode, cardName: created.CardName }
        );
    } catch (error) {
        ctx.logger.error('Error creating lead:', error);
        return fail(error);
    }
}

// ---------------------------------------------------------------------------
// b1_crm_log_activity
// ---------------------------------------------------------------------------

export function buildActivity(args: Row, bp: Row): Row {
    const kind = (args.type as ActivityKind | undefined) ?? 'call';
    const property = ACTIVITY_TYPES[kind];
    if (!property) throw new Error(`Unknown activity type '${String(args.type)}'. Use one of: ${Object.keys(ACTIVITY_TYPES).join(', ')}.`);
    const summary = String(args.summary ?? '').trim();
    if (!summary) throw new Error('summary is required.');
    const date = args.date ?? today();
    if (!isIsoDate(date)) throw new Error(`Invalid date '${String(date)}'. Use YYYY-MM-DD.`);
    const time = normalizeTime(args.time);
    const minutes = num(args.durationMinutes);

    return compact({
        CardCode: bp.CardCode,
        ActivityProperty: property,
        Details: summary.slice(0, 254),
        Notes: args.notes,
        ActivityDate: date,
        StartDate: date,
        EndDueDate: date,
        ActivityTime: time,
        StartTime: time,
        EndTime: time && minutes > 0 ? addMinutes(time, minutes) : undefined,
        ContactPersonCode: args.contactPersonCode,
        HandledBy: args.handledBy,
        SalesOpportunityId: args.opportunityId,
        Closed: args.done === true ? 'tYES' : undefined
    });
}

export async function logActivity(args: Row, ctx: WorkflowContext): Promise<ToolResult> {
    try {
        const cardCode = String(args.cardCode ?? '').trim();
        if (!cardCode) throw new Error('cardCode is required.');
        const path = await servicePath(ctx);
        const bp = await requirePartner(ctx, path, cardCode);
        const activity = buildActivity(args, bp);

        const followUp = args.followUp as Row | undefined;
        const followUpBody = followUp
            ? buildActivity({ type: 'task', ...followUp, opportunityId: args.opportunityId, contactPersonCode: args.contactPersonCode, handledBy: args.handledBy }, bp)
            : undefined;

        const summaryLines = [
            `Business partner: ${bp.CardCode} ${bp.CardName}`,
            `Activity: ${String(args.type ?? 'call')} on ${activity.ActivityDate}`
        ];
        if (followUpBody) summaryLines.push(`Follow-up: ${String(followUp?.type ?? 'task')} on ${followUpBody.ActivityDate}`);
        await confirmWrite(ctx, 'create', 'Activities', summaryLines, activity, { cardCode, withFollowUp: !!followUpBody });

        const created = (await ctx.sapClient.createEntity(path, 'Activities', activity)).data as Row;
        let next: Row | undefined;
        if (followUpBody) {
            next = (await ctx.sapClient.createEntity(path, 'Activities', { ...followUpBody, PreviousActivity: created.ActivityCode })).data as Row;
        }

        let text = `SUCCESS: Activity ${created.ActivityCode} logged for ${bp.CardCode} ${bp.CardName}`;
        if (next) text += `\nFollow-up activity ${next.ActivityCode} scheduled for ${dateOnly(next.ActivityDate)}`;
        return ok(text, { activityCode: created.ActivityCode, followUpActivityCode: next?.ActivityCode });
    } catch (error) {
        ctx.logger.error('Error logging activity:', error);
        return fail(error);
    }
}

// ---------------------------------------------------------------------------
// b1_crm_create_opportunity
// ---------------------------------------------------------------------------

export async function createOpportunity(args: Row, ctx: WorkflowContext): Promise<ToolResult> {
    try {
        const cardCode = String(args.cardCode ?? '').trim();
        const name = String(args.name ?? '').trim();
        const amount = num(args.potentialAmount);
        const closing = args.predictedClosingDate;
        if (!cardCode || !name) throw new Error('cardCode and name are required.');
        if (amount <= 0) throw new Error('potentialAmount must be greater than zero.');
        if (!isIsoDate(closing)) throw new Error('predictedClosingDate is required (YYYY-MM-DD).');

        const path = await servicePath(ctx);
        const bp = await requirePartner(ctx, path, cardCode);
        const stages = await salesStages(ctx, path);
        if (stages.length === 0) throw new Error(NO_STAGES);
        const stage = args.stageKey !== undefined ? stages.find(s => s.stageKey === num(args.stageKey)) : stages[0];
        if (!stage) throw new Error(`Stage ${String(args.stageKey)} not found. Available: ${stages.map(s => `${s.stageKey}=${s.name}`).join(', ')}.`);

        const salesPerson = args.salesPersonCode ?? (num(bp.SalesPersonCode) > 0 ? bp.SalesPersonCode : undefined);
        const start = today();
        const body = compact({
            CardCode: cardCode,
            OpportunityName: name.slice(0, 100),
            SalesPerson: salesPerson,
            StartDate: start,
            PredictedClosingDate: closing,
            MaxLocalTotal: amount,
            Remarks: args.remarks,
            SalesOpportunitiesLines: [compact({
                SalesPerson: salesPerson,
                StartDate: start,
                // A stage line's ClosingDate is when that stage ends; the next stage cannot
                // start before it. The open line therefore closes on its own start date.
                ClosingDate: start,
                StageKey: stage.stageKey,
                PercentageRate: stage.percentage,
                MaxLocalTotal: amount,
                Remarks: args.remarks
            })]
        });

        await confirmWrite(ctx, 'create', 'SalesOpportunities',
            [`Business partner: ${bp.CardCode} ${bp.CardName}`, `Opportunity: ${name}`, `Amount: ${amount}`, `Stage: ${stage.name} (${stage.percentage}%)`],
            body, { cardCode, stageKey: stage.stageKey });

        const created = (await ctx.sapClient.createEntity(path, 'SalesOpportunities', body)).data as Row;
        return ok(
            `SUCCESS: Opportunity ${created.SequentialNo} created for ${bp.CardCode} ${bp.CardName}\n  - Stage: ${stage.name} (${stage.percentage}%)\n  - Potential: ${amount}\n  - Predicted closing: ${closing}`,
            { sequentialNo: created.SequentialNo, stage }
        );
    } catch (error) {
        ctx.logger.error('Error creating opportunity:', error);
        return fail(error);
    }
}

// ---------------------------------------------------------------------------
// b1_crm_update_opportunity
// ---------------------------------------------------------------------------

export async function updateOpportunity(args: Row, ctx: WorkflowContext): Promise<ToolResult> {
    try {
        const id = num(args.sequentialNo);
        const action = args.action as 'advance' | 'win' | 'lose';
        if (!id) throw new Error('sequentialNo is required.');
        if (!['advance', 'win', 'lose'].includes(action)) throw new Error("action must be 'advance', 'win' or 'lose'.");

        const path = await servicePath(ctx);
        const opp = await readOne(ctx, path, 'SalesOpportunities', id,
            'SequentialNo,CardCode,OpportunityName,Status,SalesPerson,MaxLocalTotal,PredictedClosingDate,SalesOpportunitiesLines');
        if (!opp) throw new Error(`Opportunity ${id} not found.`);
        if (opp.Status !== 'sos_Open') throw new Error(`Opportunity ${id} is already closed (${String(opp.Status)}).`);

        const lines = (opp.SalesOpportunitiesLines as Row[] | undefined) ?? [];
        const last = lines[lines.length - 1];
        const amount = args.potentialAmount !== undefined ? num(args.potentialAmount) : num(last?.MaxLocalTotal ?? opp.MaxLocalTotal);
        const remarks = args.remarks as string | undefined;
        let patch: Row;
        let summary: string;

        if (action === 'advance') {
            const stages = await salesStages(ctx, path);
            if (stages.length === 0) throw new Error(NO_STAGES);
            const current = stages.find(s => s.stageKey === num(last?.StageKey));
            const target = args.stageKey !== undefined
                ? stages.find(s => s.stageKey === num(args.stageKey))
                : stages.find(s => s.sequence > (current?.sequence ?? -Infinity));
            if (!target) throw new Error(args.stageKey !== undefined
                ? `Stage ${String(args.stageKey)} not found. Available: ${stages.map(s => `${s.stageKey}=${s.name}`).join(', ')}.`
                : 'The opportunity is already at the last stage. Use action=win or action=lose.');
            // The new stage cannot start before the previous stage line closes.
            const previousClose = dateOnly(last?.ClosingDate);
            const start = previousClose && previousClose > today() ? previousClose : today();
            patch = {
                SalesOpportunitiesLines: [compact({
                    SalesPerson: opp.SalesPerson,
                    StartDate: start,
                    ClosingDate: start,
                    StageKey: target.stageKey,
                    PercentageRate: target.percentage,
                    MaxLocalTotal: amount,
                    Remarks: remarks
                })]
            };
            summary = `moved to stage ${target.name} (${target.percentage}%)`;
        } else {
            // B1 sets the closing date itself; ClosingDate cannot be patched.
            patch = compact({
                Status: action === 'win' ? 'sos_Sold' : 'sos_Missed',
                StatusRemarks: remarks,
                SalesOpportunitiesReasons: action === 'lose' && args.reasonCode !== undefined
                    ? [{ Reason: num(args.reasonCode) }]
                    : undefined
            });
            summary = action === 'win' ? 'closed as won' : 'closed as lost';
        }

        await confirmWrite(ctx, 'update', 'SalesOpportunities',
            [`Opportunity ${id}: ${String(opp.OpportunityName ?? '')} (${String(opp.CardCode)})`, `Action: ${summary}`],
            patch, { sequentialNo: id, action });

        await ctx.sapClient.updateEntity(path, 'SalesOpportunities', id, patch);
        return ok(`SUCCESS: Opportunity ${id} ${summary}`, { sequentialNo: id, action });
    } catch (error) {
        ctx.logger.error('Error updating opportunity:', error);
        return fail(error);
    }
}

// ---------------------------------------------------------------------------
// b1_crm_partner_overview
// ---------------------------------------------------------------------------

const OVERVIEW_BP_FIELDS = ['CardCode', 'CardName', 'CardType', 'Phone1', 'EmailAddress', 'Country', 'SalesPersonCode', 'CurrentAccountBalance', 'OpenOpportunities'];

export async function partnerOverview(args: Row, ctx: WorkflowContext): Promise<ToolResult> {
    try {
        const cardCode = String(args.cardCode ?? '').trim();
        if (!cardCode) throw new Error('cardCode is required.');
        const maxActivities = Math.min(Math.max(num(args.activities) || 10, 1), 50);
        const path = await servicePath(ctx);
        const filter = `CardCode eq ${odataString(cardCode)}`;

        await confirmSensitiveRead(ctx, 'BusinessPartners', OVERVIEW_BP_FIELDS);
        const bp = await readOne(ctx, path, 'BusinessPartners', cardCode, OVERVIEW_BP_FIELDS.join(','));
        if (!bp) throw new Error(`Business partner '${cardCode}' not found.`);

        const [activities, opportunities] = await Promise.all([
            list(ctx, path, 'Activities', {
                $select: 'ActivityCode,ActivityProperty,ActivityDate,Details,Closed,SalesOpportunityId',
                $filter: filter,
                $orderby: 'ActivityDate desc,ActivityCode desc',
                $top: maxActivities
            }),
            list(ctx, path, 'SalesOpportunities', {
                $select: 'SequentialNo,OpportunityName,Status,CurrentStageNo,MaxLocalTotal,WeightedSumLC,PredictedClosingDate',
                $filter: `${filter} and Status eq 'sos_Open'`,
                $orderby: 'PredictedClosingDate'
            })
        ]);

        const kindOf = Object.fromEntries(Object.entries(ACTIVITY_TYPES).map(([k, v]) => [v, k]));
        let text = `[BUSINESS PARTNER]\n${bp.CardCode} | ${bp.CardName} | ${bp.CardType}\n`;
        text += `Phone: ${bp.Phone1 ?? '-'} | E-mail: ${bp.EmailAddress ?? '-'} | Country: ${bp.Country ?? '-'}\n`;
        text += `Balance: ${num(bp.CurrentAccountBalance)}\n\n[OPEN OPPORTUNITIES] ${opportunities.length}\n`;
        for (const o of opportunities) {
            text += `  - #${o.SequentialNo} ${o.OpportunityName ?? ''} | potential ${num(o.MaxLocalTotal)} | weighted ${num(o.WeightedSumLC)} | closes ${dateOnly(o.PredictedClosingDate)}\n`;
        }
        text += `\n[LAST ACTIVITIES] ${activities.length}\n`;
        for (const a of activities) {
            text += `  - ${dateOnly(a.ActivityDate)} ${kindOf[String(a.Activity ?? a.ActivityProperty)] ?? a.Activity ?? a.ActivityProperty} #${a.ActivityCode}${a.Closed === 'tYES' ? ' (done)' : ''}: ${a.Details ?? ''}\n`;
        }
        return ok(text, { partner: bp, openOpportunities: opportunities, activities });
    } catch (error) {
        ctx.logger.error('Error reading partner overview:', error);
        return fail(error);
    }
}

// ---------------------------------------------------------------------------
// b1_crm_pipeline
// ---------------------------------------------------------------------------

export interface PipelineGroup { key: string; count: number; potential: number; weighted: number }

export function summarizePipeline(rows: Row[], groupBy: 'stage' | 'salesPerson', stageNames: Map<number, string>, personNames: Map<number, string>): PipelineGroup[] {
    const groups = new Map<string, PipelineGroup>();
    for (const r of rows) {
        const key = groupBy === 'stage'
            ? stageNames.get(num(r.CurrentStageNo)) ?? `Stage ${num(r.CurrentStageNo)}`
            : personNames.get(num(r.SalesPerson)) ?? `Sales employee ${num(r.SalesPerson)}`;
        const g = groups.get(key) ?? { key, count: 0, potential: 0, weighted: 0 };
        g.count += 1;
        g.potential += num(r.MaxLocalTotal);
        g.weighted += num(r.WeightedSumLC);
        groups.set(key, g);
    }
    return [...groups.values()].sort((a, b) => b.weighted - a.weighted);
}

export async function pipeline(args: Row, ctx: WorkflowContext): Promise<ToolResult> {
    try {
        const groupBy = args.groupBy === 'salesPerson' ? 'salesPerson' : 'stage';
        const path = await servicePath(ctx);
        const conditions = [`Status eq 'sos_Open'`];
        if (args.salesPersonCode !== undefined) conditions.push(`SalesPerson eq ${num(args.salesPersonCode)}`);
        if (isIsoDate(args.closingBefore)) conditions.push(`PredictedClosingDate le '${args.closingBefore}'`);

        const rows: Row[] = [];
        for (let skip = 0; skip < 5000; skip += 100) {
            const page = await list(ctx, path, 'SalesOpportunities', {
                $select: 'SequentialNo,SalesPerson,CurrentStageNo,MaxLocalTotal,WeightedSumLC',
                $filter: conditions.join(' and '),
                $orderby: 'SequentialNo',
                $top: 100,
                $skip: skip
            });
            rows.push(...page);
            if (page.length < 100) break;
        }

        const stages = await salesStages(ctx, path);
        const people = await list(ctx, path, 'SalesPersons', { $select: 'SalesEmployeeCode,SalesEmployeeName' });
        const groups = summarizePipeline(
            rows, groupBy,
            new Map(stages.map(s => [s.stageKey, s.name])),
            new Map(people.map(p => [num(p.SalesEmployeeCode), String(p.SalesEmployeeName)]))
        );
        const total = groups.reduce((t, g) => ({ count: t.count + g.count, potential: t.potential + g.potential, weighted: t.weighted + g.weighted }), { count: 0, potential: 0, weighted: 0 });

        let text = `[OPEN PIPELINE by ${groupBy}] ${total.count} opportunities | potential ${total.potential.toFixed(2)} | weighted ${total.weighted.toFixed(2)}\n`;
        for (const g of groups) text += `  - ${g.key}: ${g.count} | potential ${g.potential.toFixed(2)} | weighted ${g.weighted.toFixed(2)}\n`;
        if (stages.length === 0) text += `\nNote: ${NO_STAGES}`;
        return ok(text, { groupBy, total, groups });
    } catch (error) {
        ctx.logger.error('Error reading pipeline:', error);
        return fail(error);
    }
}
