---
name: sap-business-one-crm
description: Run the sales cycle in SAP Business One through the b1crm MCP server. Use when the user wants to register a lead, log a call, meeting, task or note with a customer or prospect, schedule a follow-up, open a sales opportunity, move it to the next stage, close it as won or lost, review a customer before a meeting, or see the open sales pipeline by stage or sales employee.
license: MIT
metadata:
  author: Erick Gómez
  version: 1.1.0
  requires: b1crm MCP server (SAP Business One 10.0 FP2608 or higher)
---

# SAP Business One CRM

This skill drives the CRM tools of the **b1crm** MCP server, which extends the SAP Business One MCP server sample (FP2608) with tools for the sales cycle. All data lives in SAP Business One: leads are business partners of type Lead, interactions are Activities, deals are Sales Opportunities.

## Tools

| Tool | Use it to |
|---|---|
| `b1_crm_partner_overview` | See a partner before acting: main data, open opportunities, latest activities |
| `b1_crm_create_lead` | Register a new prospect (checks for duplicates first) |
| `b1_crm_log_activity` | Record a call, meeting, task, note or e-mail, and schedule the next step |
| `b1_crm_create_opportunity` | Open a deal with amount, closing date and stage |
| `b1_crm_update_opportunity` | Move a deal to the next stage, or close it as won or lost |
| `b1_crm_pipeline` | Summarize open deals by stage or by sales employee |

For anything else (quotations, orders, invoices, custom fields) use the generic tools of the same server: `b1_find_entities`, `b1_get_entity_schema`, `b1_read`, `b1_write`.

## How to work

1. **Find the partner first.** If the user gives a name, search with `b1_read` on `BusinessPartners` (`contains(CardName,'...')`, select `CardCode,CardName,CardType`). If several match, ask which one. Then call `b1_crm_partner_overview` when the user wants context.
2. **Never create duplicates.** `b1_crm_create_lead` returns possible duplicates and creates nothing when the name, e-mail or phone already exists. Show them to the user; use `skipDuplicateCheck=true` only when the user confirms it is a different company.
3. **Numbering.** If the tool reports that the default series is manual, it lists the automatic series. Use the one for leads, or ask the user for a CardCode.
4. **Localization fields.** Some localizations require a tax ID on every business partner. In Mexico, when the RFC is unknown, the generic RFC is `XAXX010101000` for domestic partners and `XEXX010101000` for foreign ones; ask the user before using them.
5. **Every write is confirmed by the user** through the MCP client (elicitation). Summarize what will be created before calling the tool; do not retry a write the user declined.
6. **Activities.** Map the user's words to `type`: call, meeting, task, note, email, other. Put a short summary in `summary` (max 254 characters) and the rest in `notes`. When the user mentions a next step ("send the proposal on Friday"), pass it as `followUp` with a concrete date.
7. **Opportunities need sales stages.** If the tool says no sales stages are defined, tell the user to set them up in SAP Business One (Administration > Setup > Sales Opportunities > Sales Stages). Do not try to create stages.
8. **Dates** are `YYYY-MM-DD`; times are `HH:MM` in 24 h. Resolve relative dates ("next Tuesday") from today's date before calling a tool.
9. **Setup errors come with a hint.** When a tool answers with `Hint:`, follow it. Typical cases: no exchange rate for today (the user must enter it in SAP Business One), or an activity that needs an owner (`handledBy`, a `Users.InternalKey`) because the connection user is not a regular SAP Business One user.
10. **Personal data.** Partner overview may ask the user to confirm reading fields flagged as personal data in SAP Business One. That is expected; do not work around it.

## Examples

- "Register ACME Logistics as a lead, contact Ana Pérez, ana@acme.example" → `b1_crm_create_lead` with `contact`.
- "I just called ACME, they want a demo next Tuesday at 10" → find ACME, `b1_crm_log_activity` type `call`, with `followUp` type `meeting` on that date and time.
- "Open a 15,000 opportunity for ACME closing end of March" → `b1_crm_create_opportunity`.
- "ACME accepted the proposal" → find the open opportunity in the overview, `b1_crm_update_opportunity` action `win`.
- "How does my pipeline look this quarter?" → `b1_crm_pipeline` with `closingBefore` set to the end of the quarter.
