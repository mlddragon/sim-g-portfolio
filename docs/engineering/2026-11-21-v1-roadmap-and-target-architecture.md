# SIM-G V1: roadmap and target architecture

**Status: approved by the owner, 2026-11-21 (roadmap and target
architecture: "Looks right"; the
[Brain adoption and personal sections amendment](2026-11-21-brain-adoption-and-personal-sections.md)
with decisions B1 to B6: "Approve as recommended"). An independent security
review of the amendment comes before any code.**
V1 means Operator, Steward and Participant all using SIM-G in production, with SIM-G
managing the real Family Brain. This page shows the path (no durations) and
what SIM-G looks like when V1 is done.

## 1. The path to V1

Hexagons are owner gates. Everything else is engineering work through the
normal branch, review and CI flow.

```mermaid
flowchart TD
    NOW(["Today: production live for Operator only<br/>SIM-G sees 4 empty databases, not the Brain"])

    subgraph P0["Phase 0 · Decide"]
        A1["Owner rulings recorded<br/>(SIM-G is the Brain, personal sections,<br/>20-minute safety review, requests via queue)"]
        A2["Amendment + this plan<br/>(docs PR)"]
        A1 --> A2
    end

    G1{{"Owner approves amendment<br/>+ open decisions B1 to B6"}}
    G2{{"Independent security review<br/>of the amendment"}}

    subgraph P1["Phase 1 · SIM-G reads the real Brain"]
        B1["Page-tree roots,<br/>several roots per area"]
        B2["Area map for the existing<br/>Notion tree and shared drives"]
        B3["Outline + section fetch"]
        B1 --> B2 --> B3
    end

    G3{{"Owner: share integration with the Brain,<br/>Promote, real-data read check (B6)"}}
    B4["Measure retrieval on the real Brain<br/>(size, calls, latency baselines)"]

    subgraph P2["Phase 2 · SIM-G writes the real Brain"]
        C1["Fingerprints in SIM-G's database<br/>+ adopt on first write"]
        C2["Placement into existing sections"]
        C3["Verified receipts<br/>(client skips the re-read)"]
        C4["Typed database fields<br/>(if B3 approved)"]
    end

    subgraph P3["Phase 3 · Personal sections"]
        D1["Personal area per person"]
        D2["Parental safety review<br/>(20 min, read-only, other parent emailed)"]
        D3["Parent requests in the queue"]
    end

    G4{{"Owner: Promote,<br/>move personal pages in Notion<br/>(Flex, health, PATH notes)"}}

    subgraph P4["Phase 4 · One Brain, one way in"]
        E1["Retire empty databases, new drive,<br/>test records (Lanternfish)"]
        E2["Turn off AI tools' direct<br/>Notion access (B5)"]
        E3["Router Skill + Project<br/>instructions trimmed"]
    end

    subgraph P5["Phase 5 · Operator's other AI tools (multi-client design)"]
        M1{{"Owner decides M1 to M12"}}
        M2["Security review, then Claude,<br/>Claude Code, Codex, Cursor,<br/>Grok Primary"]
        M1 --> M2
    end

    G5{{"Release check: acceptance trace,<br/>independent AppSec review (#63)"}}

    subgraph P6["Phase 6 · Steward and Participant"]
        F2["Bind identities,<br/>connect ChatGPT"]
        F3["Per-person tests<br/>(phone, actingAs, isolation,<br/>safety review, requests)"]
        F2 --> F3
    end

    subgraph ANY["Anytime tracks"]
        X1["Owner creates Steward's and<br/>Participant's example.invalid accounts"]
        X2["GitHub Project Registry binding<br/>(PRD v1 requirement)"]
    end

    V1(["V1: Operator, Steward and Participant<br/>on SIM-G in production"])

    NOW --> P0 --> G1 --> G2 --> P1 --> G3
    G3 --> B4
    G3 --> P2 --> P3 --> G4 --> P4
    P4 --> P5
    P4 --> G5 --> P6
    X1 -.-> F2
    X2 -.-> G5
    P5 --> V1
    P6 --> V1
```

| Phase | Ends when                                                          | Owner actions                                         |
| ----- | ------------------------------------------------------------------ | ----------------------------------------------------- |
| 0     | Amendment and plan merged; rulings recorded in Notion and the repo | Merge; approve; answer B1 to B6                       |
| 1     | AI tools can search and fetch the real Brain through SIM-G         | Share the integration; Promote; attend the read check |
| 2     | Writes land in the real Brain with verified receipts               | Promote                                               |
| 3     | Personal sections, safety review and parent requests work          | Promote; move personal pages in Notion                |
| 4     | No parallel stores; SIM-G is the only way in                       | Approve each removal; turn off direct Notion access   |
| 5     | Operator's other tools connect                                     | M1 to M12; Promote                                    |
| 6     | Steward and Participant pass their per-person checks               | Create accounts; confirm each person's first sign-in  |

**Security gates (from the independent review, amendment section 7.2):**
gate G3 needs SR-1, SR-3, SR-4, SR-14, SR-15 and SR-18 fixed and tested;
Phase 2 promotion needs SR-2, SR-5, SR-6, SR-12 and SR-17; Phase 3 promotion
needs SR-7 to SR-11, SR-13, SR-16, SR-22 and a notification drill.

## 2. SIM-G at V1

### 2.1 From a model to the Brain

```mermaid
flowchart LR
    subgraph CLIENTS["AI clients (each person signs in as themselves)"]
        CG["ChatGPT<br/>Operator · Steward · Participant"]
        CL["Claude · Claude Code"]
        CX["Codex · Cursor"]
        GK["Grok Primary"]
    end

    subgraph SIMG["SIM-G (e2-micro VM)"]
        direction TB
        MCP["MCP endpoint<br/>8 operations only"]
        AUTH["Identity<br/>Google sign-in → principal"]
        POL["Policy<br/>role · area · personal owner ·<br/>safety review session"]
        RT["Router<br/>area + placement · outline/section"]
        VER["Verifier<br/>version check · receipt"]
        MCP --> AUTH --> POL --> RT --> VER
    end

    subgraph STATE["SIM-G database (no Brain content)"]
        PG[("Principals · aliases · fingerprints ·<br/>idempotency · approvals + parent requests ·<br/>safety review sessions · audit outbox")]
    end

    subgraph BRAIN["The Family Brain (canonical content)"]
        NO["Notion<br/>the existing page tree"]
        DR["Google Drive<br/>registered shared-drive folders"]
        GH["GitHub<br/>registry repos, read-only"]
    end

    LOG["Cloud Logging audit<br/>+ alert emails<br/>(both parents on a safety review)"]

    CLIENTS -->|"search_brain · fetch_record ·<br/>persist · update · append · delete ·<br/>list_approvals · resolve_approval"| MCP
    POL <--> PG
    VER <--> PG
    RT --> NO
    RT --> DR
    RT --> GH
    SIMG --> LOG
```

The model never sees provider IDs, credentials, other people's sections or
the Brain's layout rules. It sees eight operations and opaque Brain record
IDs.

### 2.2 The Brain SIM-G manages

The existing Notion tree, with the area SIM-G assigns. "Personal" is new;
everything else already exists. Drive follows the same areas through the
registered shared-drive folders.

```mermaid
flowchart TD
    ROOT["the family Operating System"]
    FH["Family & Household"]
    FS["Family Shared<br/>(homeschool, chores, meals, Family Inbox)"]
    PS["Parent & Stewardship<br/>(parents' shared work)"]
    LH["Legal Holds"]
    FC["Pages directly under Family & Household<br/>(e.g. Family Care & Provider Routing)"]
    PEO["People (new)"]
    PM["Operator — Personal<br/>(Flex and gig work, health, PATH notes)"]
    PJ["Steward — Personal<br/>(health, her own notes)"]
    PA["Participant — Personal"]
    GOV["Shared Infrastructure / Governance<br/>(Project Registry, SIM-G record)"]
    BIZ["Family Business LLC<br/>(Decision & Context Register)"]
    OPS["Operational (transient):<br/>not Family Brain"]

    ROOT --> FH
    ROOT --> GOV
    ROOT --> BIZ
    FH --> FS
    FH --> PS
    PS --> LH
    FH --> FC
    FH --> PEO
    PEO --> PM
    PEO --> PJ
    PEO --> PA

    classDef shared fill:#d9f2e3,stroke:#2e8b57,color:#000
    classDef parents fill:#dde8fb,stroke:#3567c4,color:#000
    classDef protected fill:#fbe3d9,stroke:#c4553a,color:#000
    classDef personal fill:#efe1fa,stroke:#7b3fb3,color:#000
    classDef owner fill:#eeeeee,stroke:#666,color:#000
    classDef outside fill:#ffffff,stroke:#999,stroke-dasharray: 4 3,color:#555
    class FS shared
    class PS,FC,BIZ parents
    class LH protected
    class PEO,PM,PJ,PA personal
    class GOV,ROOT,FH owner
    class OPS outside
```

| Colour | Area                    | Who sees it through SIM-G                                       |
| ------ | ----------------------- | --------------------------------------------------------------- |
| Green  | Family Shared           | Operator, Steward, Participant                                  |
| Blue   | Parent & Stewardship    | Operator, Steward (Business: proposed Operator and Steward, B1) |
| Orange | Protected (legal)       | Operator, Steward, with elevation and legal-hold rules          |
| Purple | Personal                | Only that person (parent safety review for a minor)             |
| Grey   | Governance and security | Operator                                                        |
| Dashed | Not part of the Brain   | No one through SIM-G                                            |

### 2.3 What SIM-G sees, and what the model gets

| SIM-G reads (to decide)                                                             | The model gets (to stay light)                                                    |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Verified principal and role; active safety review session, if any                   | `actingAs`                                                                        |
| Provider page or file ID, parent chain, the root it falls under, its area and owner | An opaque `brainRecordId`; the area; a readable path ("Parent & Stewardship › …") |
| Notion `last_edited_time` and editor; Drive version and modifier                    | Last edited (date, who); a version token for writes                               |
| Database schema and typed properties (for typed-field writes)                       | Only the fields asked for, when typed fields are approved                         |
| Top-level blocks and headings (for the outline)                                     | Section titles, `sectionId`s, approximate sizes; child pages as their own IDs     |
| Stored fingerprint and SIM-G's last write                                           | Nothing, unless a reconciliation readout needs it                                 |
| Full body (only when asked for `full` or a section)                                 | Only the requested section or page, size-capped, with a `truncated` flag          |

### 2.4 Getting one section out of a long page

```mermaid
sequenceDiagram
    autonumber
    actor P as Person
    participant M as AI model
    participant S as SIM-G
    participant N as Notion

    P->>M: "What's my Flex mileage rule?"
    M->>S: search_brain("Flex mileage", limit 3)
    S->>N: title search, then ancestry check per result
    S-->>M: 3 cards: id, title, area, path, snippet, ~size, hasSections
    Note over M: Gig Work Operations page is about 104,000 characters
    M->>S: fetch_record(id, view: outline)
    S->>N: top-level blocks only (a couple of calls)
    S-->>M: headings with sectionId and ~size, child pages, version
    M->>S: fetch_record(id, view: section, sectionId: "Mileage rules")
    S->>N: blocks of that section and their children only
    S-->>M: about 2,000 characters + provenance + version
    M-->>P: the answer, citing the page and section
```

About 4,000 characters reach the model instead of about 104,000, and SIM-G
makes a few provider calls instead of about 14. If the page changed between
the outline and the section, SIM-G returns `stale_version` and a fresh
outline.

### 2.5 A write, with its receipt

```mermaid
sequenceDiagram
    autonumber
    participant M as AI model
    participant S as SIM-G
    participant N as Notion
    participant DB as SIM-G database

    M->>S: update_record(id, append text, version v7, requestId)
    S->>DB: idempotency check, then look up this page's fingerprint
    S->>N: re-read page metadata (version still v7?)
    alt changed since the model read it
        S-->>M: stale_version (fetch again)
    else unchanged
        S->>N: append
        S->>N: verify the exact effect
        S->>DB: record fingerprint (adopt on first write), outcome, audit
        S-->>M: completed receipt: operationId, id, area, version v8, hash
    end
    Note over M: completed means verified, so no confirming fetch is needed
```

### 2.6 Personal sections in use

```mermaid
sequenceDiagram
    autonumber
    actor A as Participant
    actor J as Steward
    actor Ma as Operator
    participant S as SIM-G

    A->>S: persist_knowledge(parent_request: "ride Thursday, form to sign")
    S-->>A: queued
    Note over S: Family Inbox shows only "Participant has a request waiting"
    J->>S: list_approvals (scheduled morning check)
    S-->>J: Participant's request (details visible to her parents only)
    J->>S: resolve_approval(done)

    Note over Ma,S: Serious wellbeing concern
    Ma->>S: browser: re-sign-in, reason, Participant, categories, dates, confirm
    S-->>J: email: Operator started a safety review
    Ma->>S: search / fetch for 20 minutes, read-only, every read audited
    S-->>Ma: session ends at 20 minutes
```

## 3. The ChatGPT workspace audit handoff, reconciled

Source: the workspace architecture audit handoff of 2026-11-21 (owner's
local Codex outputs). Checked against `main` at `00af4fb`.

| Handoff item                                                   | Finding in the code                                                                                                       | Where it lands                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| "Storage and data-routing changes already in progress"         | None existed; this amendment is that work                                                                                 | Phases 1 to 4                                     |
| SIM-G as the preferred interface                               | Agreed; blocked until SIM-G sees the real Brain                                                                           | Phases 1 and 2                                    |
| Verified receipts, skip the redundant fetch                    | Adapters already verify before `completed`; uncertainty is preserved. Missing: the pilot proof and the router rule change | Phase 2 (4.8)                                     |
| Optimize retrieval before infrastructure                       | Search is `query` + `limit`; Notion search is title-only; fetch returns the whole page                                    | Phase 1 measures; outline and section views (4.5) |
| Gig ledger's 36 typed properties                               | `update_record` patches title and body only                                                                               | Phase 2, if B3                                    |
| Compound gig workflow (Calendar, PATH Sheets, ledger)          | Outside SIM-G's scope                                                                                                     | Native tools; later decision                      |
| Router Skill and Project instructions (1,025 → 483 characters) | Workspace and client settings, not repository code                                                                        | Phase 4                                           |
| Every family member has their own role and data                | Same goal as personal sections                                                                                            | Phases 3 and 6                                    |
| Multi-client                                                   | Proposal merged (#166); M1 to M12 open                                                                                    | Phase 5                                           |

The handoff's measurement numbers came from ChatGPT's own Notion connector,
not from SIM-G, which is why Phase 1 measures SIM-G on the real Brain before
any retrieval change beyond the outline and section views.
