import { beforeEach, describe, expect, it, vi } from 'vitest';

const auditRecord = vi.hoisted(() => vi.fn());
const requireWriteConfirmation = vi.hoisted(() => vi.fn(async () => undefined));
const requireSensitiveReadConfirmation = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../../loggers/audit-logger.js', () => ({
    AuditLogger: class {
        record(entry: unknown): void {
            auditRecord(entry);
        }
    }
}));

vi.mock('../../tools/b1-elicitation.js', () => ({
    requireWriteConfirmation,
    requireSensitiveReadConfirmation
}));

import {
    buildActivity,
    createLead,
    createOpportunity,
    logActivity,
    odataString,
    partnerOverview,
    pipeline,
    summarizePipeline,
    updateOpportunity
} from '../../tools/b1-crm-handlers.js';

type Row = Record<string, unknown>;

const STAGES = [
    { SequenceNo: 2, Name: 'Proposal', Stageno: 2, ClosingPercentage: 50, Cancelled: 'tNO', IsSales: 'tYES' },
    { SequenceNo: 1, Name: 'Lead', Stageno: 1, ClosingPercentage: 10, Cancelled: 'tNO', IsSales: 'tYES' },
    { SequenceNo: 3, Name: 'Old', Stageno: 3, ClosingPercentage: 70, Cancelled: 'tYES', IsSales: 'tYES' }
];

function createContext(data: {
    sets?: Record<string, Row[]>;
    single?: Record<string, Row | undefined>;
    personal?: string[];
    defaultSeries?: Row;
}) {
    const sapClient = {
        getB1Client: vi.fn(() => ({})),
        readEntitySet: vi.fn(async (_path: string, entitySet: string) => ({ data: { value: data.sets?.[entitySet] ?? [] } })),
        readEntity: vi.fn(async (_path: string, entitySet: string, key: string | number) => {
            const row = data.single?.[`${entitySet}(${key})`];
            if (!row) throw new Error('B1 API Error 404: not found');
            return { data: row };
        }),
        createEntity: vi.fn(async (_path: string, entitySet: string, body: Row) => ({
            data: entitySet === 'Activities'
                ? { ActivityCode: body.PreviousActivity ? 2 : 1, ActivityDate: `${String(body.ActivityDate)}T00:00:00Z` }
                : entitySet === 'SalesOpportunities'
                    ? { SequentialNo: 77 }
                    : { CardCode: body.CardCode ?? 'L0001', CardName: body.CardName }
        })),
        updateEntity: vi.fn(async () => ({ data: null })),
        dispatchRequest: vi.fn(async (options: { url: string }) => {
            if (options.url.endsWith('SeriesService_GetDefaultSeries')) return { data: data.defaultSeries ?? { Series: 1, IsManual: 'tYES' } };
            return { data: { value: [{ Series: 73, Name: 'Leads', Prefix: 'L', IsManual: 'tNO', Locked: 'tNO' }] } };
        })
    };
    const personal = new Set((data.personal ?? []).map(p => p.toLowerCase()));
    const discoveryService = {
        getDiscoveredServices: vi.fn(async () => [{ id: 'B1_SERVICE_LAYER', url: '/' }]),
        getB1MetadataManager: vi.fn(() => ({
            getEntitySchema: vi.fn(async () => ({
                properties: new Map(['Phone1', 'EmailAddress', 'CardName'].map(n => [n, { name: n, isPersonalField: personal.has(n.toLowerCase()) }]))
            }))
        }))
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    return {
        ctx: { sapClient, discoveryService, logger, companyId: 'TEST' } as never,
        sapClient
    };
}

const BP = { CardCode: 'C1', CardName: 'ACME', CardType: 'cLid', SalesPersonCode: 5 };

beforeEach(() => {
    vi.clearAllMocks();
});

describe('helpers', () => {
    it('escapes OData string literals', () => {
        expect(odataString("O'Neil")).toBe("'O''Neil'");
    });

    it('builds an activity with end time from the duration', () => {
        const a = buildActivity({ type: 'meeting', summary: 'Demo', date: '2026-12-14', time: '9:30', durationMinutes: 45 }, BP);
        expect(a).toMatchObject({ CardCode: 'C1', ActivityProperty: 'cn_Meeting', StartTime: '09:30:00', EndTime: '10:15:00', ActivityDate: '2026-12-14' });
    });

    it('rejects unknown activity types and bad dates', () => {
        expect(() => buildActivity({ type: 'fax', summary: 'x' }, BP)).toThrow(/Unknown activity type/);
        expect(() => buildActivity({ summary: 'x', date: '14/12/2026' }, BP)).toThrow(/Invalid date/);
    });

    it('groups the pipeline and sorts by weighted amount', () => {
        const groups = summarizePipeline(
            [
                { CurrentStageNo: 1, SalesPerson: 5, MaxLocalTotal: 100, WeightedSumLC: 10 },
                { CurrentStageNo: 2, SalesPerson: 5, MaxLocalTotal: 200, WeightedSumLC: 100 },
                { CurrentStageNo: 1, SalesPerson: 6, MaxLocalTotal: 50, WeightedSumLC: 5 }
            ],
            'stage',
            new Map([[1, 'Lead'], [2, 'Proposal']]),
            new Map()
        );
        expect(groups).toEqual([
            { key: 'Proposal', count: 1, potential: 200, weighted: 100 },
            { key: 'Lead', count: 2, potential: 150, weighted: 15 }
        ]);
    });
});

describe('b1_crm_create_lead', () => {
    it('returns duplicates instead of creating', async () => {
        const { ctx, sapClient } = createContext({ sets: { BusinessPartners: [{ CardCode: 'C9', CardName: 'ACME SA', CardType: 'cCustomer' }] } });
        const result = await createLead({ cardName: 'ACME' }, ctx);
        expect(result.structuredContent).toMatchObject({ created: false });
        expect(sapClient.createEntity).not.toHaveBeenCalled();
    });

    it('explains automatic series when the default one is manual', async () => {
        const { ctx } = createContext({});
        const result = await createLead({ cardName: 'NEW CO' }, ctx);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/73 \(Leads, prefix L\)/);
    });

    it('creates a lead with series, contact and confirmation', async () => {
        const { ctx, sapClient } = createContext({});
        const result = await createLead({ cardName: 'NEW CO', series: 73, email: 'a@b.c', contact: { name: 'Ana' } }, ctx);
        expect(result.isError).toBeUndefined();
        expect(requireWriteConfirmation).toHaveBeenCalledOnce();
        expect(sapClient.createEntity).toHaveBeenCalledWith('/', 'BusinessPartners', expect.objectContaining({
            CardType: 'cLid', Series: 73, EmailAddress: 'a@b.c', ContactEmployees: [{ Name: 'Ana' }]
        }));
        expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({ event: 'WriteConfirmationApproved' }));
    });

    it('does not write when the user declines', async () => {
        requireWriteConfirmation.mockRejectedValueOnce(new Error('Write operation was declined by the user.'));
        const { ctx, sapClient } = createContext({});
        const result = await createLead({ cardName: 'NEW CO', cardCode: 'L1' }, ctx);
        expect(result.isError).toBe(true);
        expect(sapClient.createEntity).not.toHaveBeenCalled();
    });
});

describe('b1_crm_log_activity', () => {
    it('creates the activity and a linked follow-up', async () => {
        const { ctx, sapClient } = createContext({ single: { 'BusinessPartners(C1)': BP } });
        const result = await logActivity({ cardCode: 'C1', summary: 'Called', followUp: { summary: 'Send quote', date: '2026-12-20' } }, ctx);
        expect(result.structuredContent).toEqual({ activityCode: 1, followUpActivityCode: 2 });
        expect(sapClient.createEntity).toHaveBeenLastCalledWith('/', 'Activities', expect.objectContaining({ ActivityProperty: 'cn_Task', PreviousActivity: 1 }));
    });

    it('fails clearly for an unknown partner', async () => {
        const { ctx } = createContext({});
        const result = await logActivity({ cardCode: 'X', summary: 'x' }, ctx);
        expect(result.content[0].text).toMatch(/not found/);
    });
});

describe('opportunities', () => {
    it('opens at the first active stage with the partner sales employee', async () => {
        const { ctx, sapClient } = createContext({ single: { 'BusinessPartners(C1)': BP }, sets: { SalesStages: STAGES } });
        const result = await createOpportunity({ cardCode: 'C1', name: 'ERP', potentialAmount: 1000, predictedClosingDate: '2027-01-31' }, ctx);
        expect(result.structuredContent).toMatchObject({ sequentialNo: 77, stage: { stageKey: 1, percentage: 10 } });
        expect(sapClient.createEntity).toHaveBeenCalledWith('/', 'SalesOpportunities', expect.objectContaining({
            SalesPerson: 5,
            SalesOpportunitiesLines: [expect.objectContaining({ StageKey: 1, PercentageRate: 10, MaxLocalTotal: 1000 })]
        }));
    });

    it('explains when no sales stages exist', async () => {
        const { ctx } = createContext({ single: { 'BusinessPartners(C1)': BP } });
        const result = await createOpportunity({ cardCode: 'C1', name: 'ERP', potentialAmount: 1, predictedClosingDate: '2027-01-31' }, ctx);
        expect(result.content[0].text).toMatch(/No sales stages/);
    });

    it('advances to the next stage by adding a line', async () => {
        const opp = { SequentialNo: 7, CardCode: 'C1', Status: 'sos_Open', SalesPerson: 5, MaxLocalTotal: 1000, PredictedClosingDate: '2027-01-31T00:00:00Z', SalesOpportunitiesLines: [{ StageKey: 1, MaxLocalTotal: 1000, ClosingDate: '2027-02-10T00:00:00Z' }] };
        const { ctx, sapClient } = createContext({ single: { 'SalesOpportunities(7)': opp }, sets: { SalesStages: STAGES } });
        await updateOpportunity({ sequentialNo: 7, action: 'advance' }, ctx);
        expect(sapClient.updateEntity).toHaveBeenCalledWith('/', 'SalesOpportunities', 7, {
            SalesOpportunitiesLines: [expect.objectContaining({ StageKey: 2, PercentageRate: 50, StartDate: '2027-02-10', ClosingDate: '2027-02-10' })]
        });
    });

    it('closes as won and refuses closed opportunities', async () => {
        const open = { SequentialNo: 7, Status: 'sos_Open', SalesOpportunitiesLines: [] };
        const { ctx, sapClient } = createContext({ single: { 'SalesOpportunities(7)': open, 'SalesOpportunities(8)': { ...open, Status: 'sos_Sold' } } });
        await updateOpportunity({ sequentialNo: 7, action: 'win' }, ctx);
        expect(sapClient.updateEntity).toHaveBeenCalledWith('/', 'SalesOpportunities', 7, { Status: 'sos_Sold' });
        const closed = await updateOpportunity({ sequentialNo: 8, action: 'lose' }, ctx);
        expect(closed.content[0].text).toMatch(/already closed/);
    });
});

describe('reads', () => {
    it('asks for confirmation when the overview selects personal fields', async () => {
        const { ctx } = createContext({ single: { 'BusinessPartners(C1)': BP }, personal: ['Phone1'] });
        await partnerOverview({ cardCode: 'C1' }, ctx);
        expect(requireSensitiveReadConfirmation).toHaveBeenCalledWith(expect.objectContaining({ selectedPersonalFields: ['Phone1'] }));
    });

    it('does not ask when no personal fields are selected', async () => {
        const { ctx } = createContext({ single: { 'BusinessPartners(C1)': BP } });
        await partnerOverview({ cardCode: 'C1' }, ctx);
        expect(requireSensitiveReadConfirmation).not.toHaveBeenCalled();
    });

    it('summarizes the pipeline by sales employee', async () => {
        const { ctx } = createContext({
            sets: {
                SalesOpportunities: [{ SalesPerson: 5, CurrentStageNo: 1, MaxLocalTotal: 100, WeightedSumLC: 10 }],
                SalesStages: STAGES,
                SalesPersons: [{ SalesEmployeeCode: 5, SalesEmployeeName: 'Ana' }]
            }
        });
        const result = await pipeline({ groupBy: 'salesPerson' }, ctx);
        expect(result.structuredContent).toMatchObject({ groups: [{ key: 'Ana', count: 1 }] });
    });
});
