# Orchestrator: Specification

Document version: 5 (draft). Date: 2026-12-03. Language: ASD-STE100 Simplified Technical English.

This is version 5 of the document. It replaces version 4. It adds the gauge loop, which lets one work model do the propose role and the code role. Section 9 is new. Sections 2, 3, 4, 6, 7.3, 8.6, 10 and 12 have changes. Version 2 keeps the reasons for the design, the milestones and the open questions.

Section 7 shows how a request from the user becomes a code change. Section 8 shows how logic finds candidates and applies policies. Section 9 shows how the system examines and corrects the answers of a model.

## 1. Purpose

Orchestrator is a case engine for software development with AI. The user speaks to a coding agent. The agent sends each request to Orchestrator. Orchestrator keeps the work as cases. It uses rules to find the legal next step. It gives each model call one small, exact job.

The goal is to let small, fast models do useful development work. The system must also operate on a local machine with 32 GB of memory.

## 2. Main design principles

1. **Cases, not a fixed workflow.** The sequence of development steps is not always the same. Thus the system uses cases. A case has a state, a case file and an event history.
2. **Models interpret, and rules decide.** A model changes free text into a typed event. A model also fills one slot of a case file. The rules decide the next step.
3. **Proposals, not direct changes.** A model does not change a case directly. It makes a proposal. Validators examine the proposal. A validator is code, not a model. The approval policy tells if the user must approve the proposal.
4. **Status comes from evidence.** A case is complete only when evidence shows it. Commits, test results and checks are evidence.
5. **Small context.** Each model call gets a small context pack. This is also true for cloud models. Then a local model can replace a cloud model later.
6. **Events are the source of truth.** The event record is append-only. A case lives longer than a session. A case continues after a restart.
7. **Logic finds, a model selects.** The inference service finds the candidates and the policy results. A model selects from the candidates. The engine decides the step.
8. **Code first, then the gauge, then the user.** Code examines an answer first. A second model then gauges only what code cannot examine. When the gauge is not sure, the user decides.
9. **Small judgments.** The gauge answers one closed question at a time. It does not make one large judgment.

## 3. Terms

| Term | Meaning |
|---|---|
| Agent | The coding agent that the user speaks to. |
| Session | One conversation between the user, the agent and Orchestrator. |
| Change case | One change to the software, for example a feature or a defect repair. |
| Plan | The work items of a change case and the dependencies between them. |
| Task case | One unit of code work. It usually gives one code change. |
| Case file | All the data and evidence of a case. |
| Slot | One field of a case file that a model or a person must fill. |
| Typed event | An event from a closed list, for example Approve, Amend or Answer. |
| Proposal | A list of changes to a case file. The system does not apply it until it is accepted. |
| Scope | The files and commands that a task case can use. |
| Result | The record that a task case sends to its parent when it closes. |
| Context pack | A small set of knowledge for one step. It has a size limit, its sources and a revision identifier. |
| Code graph | A derived index of the code. It has files, symbols, links, tests and calculated values. |
| Ontology | The formal definition of the classes, the links and their logic. It is written in OWL. |
| Inference service | The part that runs the OWL reasoner, the policy rules and the closed checks. It is not the propose role. |
| Candidate class | A class that the ontology defines by its conditions. The reasoner finds its members. |
| Policy rule | A rule in SWRL. It adds knowledge, for example a risk, a mandatory task or a violation. |
| Closed check | A check that reads the data as complete. It can find that something is absent. |
| Inferred fact | A statement that logic derives from facts and evidence. |
| Justification | The smallest set of statements that causes an inferred fact or a contradiction. |
| Slice | The part of the data that one case touches. |
| Work model | A model that does the propose role and the code role. |
| Gauge | The third job of the triage role: to examine an answer or a request against one slot criterion. |
| Slot criterion | One closed question that an answer to a slot must meet. It is not an acceptance criterion of the requirements. |
| Code criterion | A slot criterion that code examines. |
| Gauge criterion | A slot criterion that the triage role examines. |
| Verdict | The result for one slot criterion: Yes, No or Not sure, with a reason. |
| Coach prompt | A fixed text for one slot criterion. The engine sends it to the model when the criterion fails. |
| Attempt | One answer of a model to one slot. |
| Envelope | The type of a reply: Answer, Ask user, Tool request or Not possible. |
| Request reason | The part of a request that names one open slot criterion and tells what is unknown. |

## 4. Parts of the system

```mermaid
flowchart LR
  U["User"] <--> AG["Coding agent"]
  AG <-->|"messages, tool calls, tool results"| EN
  subgraph OR["Orchestrator"]
    EN["Engine<br/>rules, validators, slot criteria, approval policy"]
    TR["Triage role<br/>interpret, select, gauge"]
    PR["Propose role"]
    CO["Code role"]
    REC["Event record"]
  end
  EN <--> TR
  EN <--> PR
  EN <--> CO
  EN --> REC
  REC --> RM["Read model and viewer"]
  REC -->|case state| INF
  REPO["Repository and tools"] --> IX["Indexer"]
  IX --> CG["Code graph"]
  CG --> INF["Inference service<br/>ontology, policy rules, closed checks"]
  INF -->|"context packs, inferred facts, justifications"| EN
```

| Part | Job |
|---|---|
| Engine | Records the events. Calculates the legal steps. Runs the validators and the code criteria. Sends the coach prompts. Applies the approval policy. |
| Triage role | Changes free text into typed events. Selects a step only when the rules give a tie. Gauges an answer or a request against one gauge criterion. |
| Propose role | Fills one slot at a time. Each reply has an envelope: Answer, Ask user, Tool request or Not possible. |
| Code role | Does the work of one task case with tool calls. |
| Indexer | Makes and updates the code graph after each file change. It is code, not a model. |
| Inference service | Finds candidates, applies policy rules and runs closed checks on one slice. It gives a justification for each result. It is code, not a model. |
| Event record | Keeps all the events. It is append-only. It is the source of truth. |
| Read model and viewer | Shows the cases, their state and their history. It cannot change a case. |

A role is not a model. A profile connects each role to a model.

| Profile | Triage role | Propose role | Code role |
|---|---|---|---|
| Cloud (default) | Cloud model | Cloud model | Cloud model |
| Local, two models | Small local model | One work model does the two roles | |
| Local, three models | Small local model | Larger local model | Small local model |
| Mixed | Each role can use a cloud model or a local model | | |

In the profile with two models, the two models stay in memory together. A change of model in memory is not necessary. An open model with mixture-of-experts architecture, for example Mellum 2.1, is a possible work model. The profile is a setting, and the team must measure each work model against the recorded calls.

The model of the triage role must be a different model from the work model. Then the gauge does not share the errors of the work model.

## 5. Cases

```mermaid
flowchart TB
  CC["Change case<br/>Is the product correct?"]
  T1["Task case A"]
  T2["Task case B"]
  CC -->|the plan releases| T1
  CC -->|the plan releases| T2
  T1 -->|result| CC
  T2 -->|result| CC
```

### 5.1 Change case

```mermaid
stateDiagram-v2
  [*] --> Intake
  Intake --> Define : accepted
  Define --> Plan : requirements approved
  Plan --> Execute : plan approved
  Execute --> Plan : task case escalated, failed, split or abandoned
  Execute --> Verify : all task cases closed as Resolved
  Verify --> Plan : a criterion has no evidence
  Verify --> Closed : the user accepts the outcome
  Intake --> Closed : rejected or duplicate
  Closed --> [*]
```

When a task case is open, the change case is blocked. A result removes the block. A task case that closes as Split or Abandoned does not count as resolved. The change case then makes a new plan.

### 5.2 Task case

```mermaid
stateDiagram-v2
  [*] --> Understand
  Understand --> Implement : objective and scope recorded
  Implement --> SelfCheck : change complete
  SelfCheck --> Implement : a check fails, retries left
  SelfCheck --> Integrate : checks pass
  Integrate --> Closed : merged and checks pass
  Understand --> Closed : escalated
  SelfCheck --> Closed : no retries left, escalated
  Implement --> Closed : change outside the scope, escalated
  Understand --> Closed : split or abandoned
  Implement --> Closed : split or abandoned
  SelfCheck --> Closed : split or abandoned
  Integrate --> Closed : split or abandoned
  Closed --> [*]
```

A task case must not expand its scope. It closes as Escalated. Then the change case makes a new plan.

## 6. The engine loop

Each input goes through the same loop.

```mermaid
flowchart TB
  IN["Input"] --> S{"Structured?"}
  S -->|yes| EV["Typed event"]
  S -->|no| TR["The triage role interprets the text"]
  TR -->|low confidence| ASK["Ask the user one question"]
  TR -->|high confidence| EV
  EV --> REC["Record the event"]
  REC --> INF["The inference service gives the inferred facts for the slice"]
  INF --> RU["The rules calculate the legal steps"]
  RU -->|one step| DO["Do the step"]
  RU -->|more than one step| FP["A fixed priority selects. The triage role selects only on a tie."]
  FP --> DO
  DO -->|fill a slot| PR["Propose role"]
  DO -->|code work| CO["Code role"]
  PR --> GL{"Gauge loop (section 9):<br/>do all slot criteria pass?"}
  GL -->|no, attempts left| PR
  GL -->|no attempts left, or not sure| ASK
  GL -->|yes, approval necessary| AP["Ask for approval"]
  GL -->|yes, no approval necessary| REC
```

## 7. From a user request to a code change

The diagrams in this section follow one feature request. They start at the first message and stop when the change case closes. The participants are:

- **User** and **Agent**: the person and the coding agent.
- **Engine**: the core of Orchestrator. It has the rules and the event record.
- **Triage**, **Propose** and **Code**: the model roles.
- **Graph**: the code graph and its indexer.

### 7.1 Overview

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant Agent
  participant Engine
  participant Propose
  participant Code
  User->>Agent: "Add refunds to the order page"
  Agent->>Engine: message
  Engine->>Engine: open a change case
  Engine->>Propose: fill the requirements
  Propose-->>Engine: requirements proposal
  Engine-->>Agent: requirements for approval
  User->>Agent: approve
  Agent->>Engine: Approve event
  Engine->>Propose: fill the plan (work items)
  Propose-->>Engine: plan proposal
  Engine-->>Agent: plan for approval
  User->>Agent: approve
  Agent->>Engine: Approve event
  loop for each released task case
    Engine->>Code: task case and context pack
    Code-->>Agent: tool calls
    Agent-->>Engine: tool results
    Engine->>Engine: record the result, remove the block
  end
  Engine-->>Agent: evidence for each criterion
  User->>Agent: accept the outcome
  Agent->>Engine: Approve event
  Engine->>Engine: close the change case as Resolved
```

Each proposal in this diagram goes through the gauge loop of section 9 before the user sees it.

### 7.2 Interpretation of a user message

A reply in free text goes through the triage role. A structured reply does not go through the triage role. A click on Approve is an example of a structured reply.

```mermaid
sequenceDiagram
  actor User
  participant Agent
  participant Engine
  participant Triage
  User->>Agent: "Yes, but also do partial refunds"
  Agent->>Engine: message
  Engine->>Triage: interpret the text (closed list of events)
  Triage-->>Engine: Amend (0.92), Approve (0.88)
  Note over Engine: The reply has an approval and a change.<br/>The engine applies the change first.
  Engine->>Engine: record the Amend event
  Engine->>Engine: the rules give one legal step: change the requirements
  Engine-->>Agent: changed proposal for approval
  Agent-->>User: show the changed requirements
  alt the confidence is below the threshold
    Engine-->>Agent: one question to the user
  end
```

### 7.3 Fill a slot (requirements or plan)

```mermaid
sequenceDiagram
  participant Engine
  participant Propose
  participant Graph
  actor User
  Engine->>Graph: question: Locate "refund logic"
  Graph-->>Engine: context pack (facts first, hints marked)
  Engine->>Propose: fill the slot "work items", with a schema, the slot criteria and the context pack
  Propose-->>Engine: reply with an envelope
  alt the envelope is Answer
    Engine->>Engine: gauge loop: code criteria, then gauge criteria (section 9.4)
  else the envelope is Ask user or Tool request
    Engine->>Engine: request gates (sections 9.5 and 9.6)
  else the envelope is Not possible
    Engine-->>User: the reason, and one question
  end
  Engine-->>User: proposal with the options Approve, Amend and Reject
```

Each option in a plan shows its impact, its tests and its risk. These values come from the code graph. Code calculates them. A model does not estimate them. Section 8.6 shows how the inference service finds the candidates for the options.

### 7.4 Code work for one task case

```mermaid
sequenceDiagram
  participant Engine
  participant Code
  participant Agent
  participant Graph
  Engine->>Engine: release a work item as a task case, block the change case
  Engine->>Graph: questions: Impact, Verify
  Graph-->>Engine: context pack
  Engine->>Code: objective, scope and context pack
  loop until the change is complete
    Code->>Engine: tool call (change a file)
    Engine->>Engine: examine the call against the scope
    alt the call is outside the scope
      Engine->>Engine: record a finding, close the task case as Escalated
    else the call is in the scope
      Engine->>Agent: tool call
      Agent-->>Engine: tool result
      Engine->>Graph: a file changed
      Graph->>Graph: update the overlay of this task case
    end
  end
  Code->>Engine: tool call (run the tests)
  Engine->>Agent: run the tests
  Agent-->>Engine: test result
  alt the tests fail and retries are left
    Engine->>Code: the data of the failure
  else the tests pass
    Engine->>Agent: integrate the change
    Agent-->>Engine: merged, the checks pass
    Code->>Engine: handoff note
    Engine->>Engine: close the task case as Resolved, send the result to the parent
    Engine->>Engine: remove the block on the change case
  end
```

The code role writes text while it works. This text goes directly to the session. It does not go through the event record.

### 7.5 Escalation and a new plan

```mermaid
sequenceDiagram
  actor User
  participant Agent
  participant Engine
  participant Propose
  Engine->>Engine: the task case closes as Escalated (the scope is too large)
  Engine->>Engine: the result removes the block, the rules give: make a new plan
  Engine->>Propose: fill the plan again, with the escalation result
  Propose-->>Engine: new plan proposal
  Engine-->>Agent: new plan for approval
  User->>Agent: approve
  Agent->>Engine: Approve event
  Engine->>Engine: release the new task cases
```

### 7.6 Continue in a new session

```mermaid
sequenceDiagram
  actor User
  participant Agent
  participant Engine
  Note over Engine: The system stopped during a task case
  Engine->>Engine: restart, then make the state again from the event record
  User->>Agent: new session: "Continue the refund work"
  Agent->>Engine: attach the session
  Engine-->>Agent: case summary, changes since the last session, next step
  Note over Agent: attach runs no step
  Agent->>Engine: continue the open task case from its last event
```

## 8. Ontology and policy reasoning

### 8.1 Three types of logic

An OWL reasoner does not search for a plan. It finds the members of a class, it infers links, and it finds contradictions. SWRL rules add knowledge. Neither of them can find that something is absent. Thus the inference service has three stages.

```mermaid
flowchart LR
  D["Facts and evidence<br/>snapshot, overlay, case state"] --> O["1. OWL reasoner<br/>classes, links, contradictions"]
  O --> S["2. Policy rules in SWRL<br/>risk, mandatory tasks, blocks, violations"]
  S --> C["3. Closed checks<br/>ready, complete, closure"]
  C --> E["Engine<br/>legal steps, fixed priority"]
  O -.->|justifications| E
```

| Policy type | Stage | Example |
|---|---|---|
| Find candidates | OWL reasoner | "Which symbols are safe extension points?" |
| Derive a value or a class | OWL reasoner or policy rule | "This case is high risk." |
| Trigger a mandatory task | Policy rule | "A change to a migration file needs a rollback." |
| Find a contradiction | OWL reasoner | "This proposal changes a forbidden file." |
| Entry guard, exit guard, closure | Closed check | "Each acceptance criterion has evidence." |
| Priority, retries, time limits | Engine | "Escalate to the user when retries are used up." |

The retry bound is an engine setting, with the default 2.

### 8.2 Refinements to the ontology

The ontology has three modules: the case module, the code module and the policy module. Each module has a version.

**Link semantics**

| Refinement | Example | Use |
|---|---|---|
| Transitive link | `reaches` is the transitive parent of `calls` | The Impact question |
| Transitive link | `dependsOnAll` is the transitive parent of `dependsOn` | Blocks through a sequence of work items |
| Inverse link | `covers` and `coveredBy` | Questions in the two directions |
| Chain of links | `deliveredBy`, then `changes`, then `partOf`, gives `touchesPackage` | The Precedent question |
| Disjoint classes | `InScopeFile` and `ForbiddenFile` | A contradiction when a proposal breaks the scope |
| Different individuals | All stages, reason codes and risk levels are different | Correct results for value classes |

The direct links `calls` and `dependsOn` stay not transitive. Then the direct structure is not lost.

**Candidate classes**

```mermaid
classDiagram
  class PublicInterfaceSymbol {
    Symbol
    exposes some Endpoint
  }
  class ExtensionPoint {
    Symbol
    implements some Interface
    coveredBy some Test
    riskLevel is Low
  }
  class HighImpactFile {
    File
    fanIn more than the limit
  }
  class PrecedentCase {
    ChangeCase
    state is Resolved
    touchesPackage some TargetPackage
  }
  class HighRiskCase {
    ChangeCase
    changes some HighImpactFile
  }
  Symbol <|-- PublicInterfaceSymbol
  Symbol <|-- ExtensionPoint
  File <|-- HighImpactFile
  ChangeCase <|-- PrecedentCase
  ChangeCase <|-- HighRiskCase
```

Each candidate class has necessary and sufficient conditions. The reasoner finds the members. Nobody assigns them.

**Closed data from the indexer**

The reasoner cannot infer that a symbol has no test. Thus the indexer writes counts as facts, for example "test count: 0". A class or a rule can then use the count.

### 8.3 Trust classes, overlays and time

```mermaid
flowchart TB
  subgraph IN["Input to the inference service"]
    F["Fact graph<br/>structure from the indexer"]
    E["Evidence graph<br/>calculated values and history"]
    OV["Overlay graph<br/>the changes of one open task case"]
    CS["Case state graph<br/>a projection of the event record at one event"]
  end
  H["Hint graph<br/>summaries, notes, proposed decisions"]
  IN --> INF["Inference service"]
  H -.->|"not an input"| INF
  INF --> R["Inferred facts<br/>trust class: evidence, with a justification"]
```

- Each trust class is a different named graph. Each graph records its source and its revision.
- The inference service reads the fact graph, the evidence graph, one overlay and the case state. It does not read the hint graph.
- The ontology has no state changes. Thus the case state graph is a projection at one event, as the read model is.
- An inferred fact has the trust class "evidence".

### 8.4 Policy rules in SWRL

A policy rule adds knowledge to the slice. These are examples:

```
# Derive a risk
ChangeCase(?c) ^ changes(?c, ?f) ^ partOf(?f, ?p) ^ hasTag(?p, "payments")
  -> HighRiskCase(?c)

# Trigger a mandatory task
TaskCase(?t) ^ changes(?t, ?f) ^ MigrationFile(?f)
  -> requiresTask(?t, WriteRollback)

# Apply a limit
File(?f) ^ fanIn(?f, ?n) ^ swrlb:greaterThan(?n, 40)
  -> HighImpactFile(?f)

# Derive a block, in the positive direction
dependsOn(?w, ?p) ^ OpenWorkItem(?p)
  -> BlockedWorkItem(?w)

# Record a violation against a policy that exists
TaskCase(?t) ^ changes(?t, ?f) ^ ForbiddenFile(?f)
  -> violates(?t, ScopePolicy)
```

A policy rule has these limits:

| Limit | Effect | Solution |
|---|---|---|
| No negation and no absence | A rule cannot say "ready" as "not blocked". | The rule derives "blocked". A closed check reads "not blocked". |
| No "all" and no counts | A rule cannot say "each criterion has evidence". | A closed check, or a count from the indexer |
| Only additions | A rule cannot remove a fact or win against a different rule. | The engine applies the priority. |
| No new individuals | A rule cannot make a finding. | The rule links to a policy. The engine makes the finding. |

Each policy rule has an identifier and a version. The ontology has the policies, the mandatory tasks and the risk levels as individuals.

### 8.5 Closed checks

A closed check reads the slice as complete. These are the minimum closed checks:

| Closed check | Used by |
|---|---|
| A work item is ready: it is not a blocked work item. | Release of a task case |
| Each acceptance criterion has evidence. | Exit of Verify, closure of a change case |
| No blocker finding is open. | Closure of a case |
| Each objective has a test or a check. | Closure of a task case |
| No child case is open. | Closure of a parent case |
| Each mandatory task from a policy rule is done. | Exit of a stage |

### 8.6 Sequences

**Find the candidates for a plan**

```mermaid
sequenceDiagram
  participant Engine
  participant Inference
  participant Graph
  participant Propose
  actor User
  Engine->>Inference: candidates for the slot "work items", target: refund package
  Inference->>Graph: get the slice (facts, evidence, case state)
  Graph-->>Inference: slice
  Inference->>Inference: classify: ExtensionPoint, HighImpactFile, PrecedentCase
  Inference-->>Engine: candidates, each with a justification
  Engine->>Propose: fill the slot, select only from these candidates
  Propose-->>Engine: Answer with options
  Engine-->>User: options, each with its impact, tests, risk and reason
```

**Validate a proposal by contradiction**

The consistency check is a code criterion of the gauge loop.

```mermaid
sequenceDiagram
  participant Propose
  participant Engine
  participant Inference
  Propose-->>Engine: Answer: work item B changes the file "ledger"
  Engine->>Inference: add the proposal to a copy of the slice, check consistency
  Inference->>Inference: "ledger" is a ForbiddenFile and an InScopeFile
  Note over Inference: The two classes are disjoint
  Inference-->>Engine: inconsistent, with the justification
  Engine->>Propose: coach prompt, with the justification as the reason
  Propose-->>Engine: corrected Answer
  Engine->>Inference: check again
  Inference-->>Engine: consistent
```

**A policy rule triggers a mandatory task during code work**

```mermaid
sequenceDiagram
  participant Code
  participant Engine
  participant Graph
  participant Inference
  Code->>Engine: tool call: add a migration file
  Engine->>Graph: a file changed
  Graph->>Graph: update the overlay
  Engine->>Inference: apply the policy rules to the slice
  Inference-->>Engine: requiresTask(task case, WriteRollback), with the justification
  Engine->>Engine: record the event, add the mandatory task
  Engine->>Code: new task: write and test a rollback
  Code->>Engine: tool calls for the rollback
  Engine->>Inference: closed check: each mandatory task is done
  Inference-->>Engine: true
  Engine->>Engine: the exit of the stage is legal
```

**Release of a work item, and the reason for a block**

```mermaid
sequenceDiagram
  actor User
  participant Agent
  participant Engine
  participant Inference
  Engine->>Inference: which work items are ready?
  Inference->>Inference: policy rule: C depends on B, B is open, thus C is blocked
  Inference->>Inference: closed check: E is not blocked
  Inference-->>Engine: ready: E. Blocked: C, with the justification
  Engine->>Engine: release E as a task case
  User->>Agent: "Why is C not started?"
  Agent->>Engine: Question event
  Engine-->>Agent: "C depends on B. B is open."
```

### 8.7 Limits

- The inference service must work on a slice, not on the full code graph. Full reasoning on a large graph is slow and uses much memory.
- The ontology must stay in a profile of OWL that rules can implement. This keeps the time of each call small.
- The support for SWRL is not equal in all reasoners. The policy rules must use only the functions that the selected reasoner supports.
- If negation in policy rules becomes necessary frequently, a different rule language with negation can replace SWRL. The three stages stay the same.

## 9. The gauge loop

### 9.1 The idea

A small work model does not always give a correct answer at the first attempt. A larger model is not available to examine the answer. Thus the system examines each answer against a list of slot criteria. When a criterion fails, a fixed coach prompt tells the model what to correct. The model then tries again.

```mermaid
flowchart LR
  EN["Engine<br/>slot criteria, coach prompts, budgets"] -->|slot, criteria, context pack| WM["Propose role or code role"]
  WM -->|reply with an envelope| EN
  EN -->|code criteria| VA["Validators and inference service"]
  EN -->|one gauge criterion and the answer| GM["Triage role as gauge"]
  GM -->|Yes, No or Not sure, with a reason and a quote| EN
  EN <-->|questions, proposals| U["User"]
  EN <-->|approved tool calls| TL["Tools and code graph"]
```

Three parts examine an answer, in this sequence:

| Sequence | Part | What it examines |
|---|---|---|
| 1 | Code | All that code can examine: the schema, names, counts, cycles, consistency with the ontology |
| 2 | Gauge | Only what code cannot examine, one closed question at a time |
| 3 | User | The proposal, and each answer where the gauge is not sure |

### 9.2 Ontology of the gauge loop

```mermaid
classDiagram
  Slot "1" --> "1..*" SlotCriterion : must meet
  SlotCriterion "1" --> "1" CoachPrompt : has
  Attempt "*" --> "1" Slot : fills
  Attempt "1" --> "1" Envelope : has
  Attempt "1" --> "*" Verdict : gets
  Verdict "*" --> "1" SlotCriterion : for
  Envelope <|-- Answer
  Envelope <|-- AskUser
  Envelope <|-- ToolRequest
  Envelope <|-- NotPossible
  AskUser "1" --> "1" RequestReason : has
  ToolRequest "1" --> "1" RequestReason : has
  RequestReason "*" --> "1" SlotCriterion : names
  Slot "1" --> "1" Budget : limited by
  class SlotCriterion {
    identifier and version
    closed question
    kind: code or gauge
    priority
  }
  class Verdict {
    Yes, No or Not sure
    reason
    quoted text
  }
  class Budget {
    attempts
    tool requests
    questions to the user
  }
```

The body of an Answer must agree with the schema of the slot. A field of the schema can be free text. Code examines the structure. The gauge examines the free text.

### 9.3 Slot criteria

Each slot has a list of slot criteria. Each slot criterion is one closed question with a coach prompt. This is an example for the slot "work items":

| Slot criterion | Kind | Coach prompt when it fails |
|---|---|---|
| Each file that the answer names is in the code graph. | Code | "These files do not exist: {list}. Use only files from the context pack." |
| Each acceptance criterion has a minimum of one work item. | Code | "No work item covers: {list}. Add a work item or tell why not." |
| The dependencies have no cycles. | Code | "This cycle exists: {list}. Remove one dependency." |
| The answer is consistent with the ontology. | Code | "This contradiction exists: {justification}. Correct it." |
| Each work item tells how to verify it. | Gauge | "Work item {id} has no verification. Name a test or a check." |
| Each work item is one change with one purpose. | Gauge | "Work item {id} has two purposes: {reason}. Divide it." |
| The answer does not add scope that the requirements do not have. | Gauge | "This is not in the requirements: {quote}. Remove it or ask the user." |

The properties of a slot criterion:

- It has a Yes or No answer.
- The gauge must quote the text of the answer that supports its verdict. If it cannot quote, the verdict is Not sure.
- The engine fills the coach prompt from the verdict. The gauge does not write the coaching.

A lower priority number means a higher priority. Code criteria rank above gauge criteria.

### 9.4 The loop for one slot

```mermaid
stateDiagram-v2
  [*] --> Attempt
  Attempt --> CodeCriteria : Answer
  Attempt --> RequestGates : Ask user or Tool request
  Attempt --> ToUser : Not possible
  CodeCriteria --> Coach : a code criterion fails
  CodeCriteria --> GaugeCriteria : all code criteria pass
  GaugeCriteria --> Coach : a gauge criterion fails
  GaugeCriteria --> ToUser : Not sure
  GaugeCriteria --> Accepted : all slot criteria pass
  Coach --> Attempt : attempts left
  Coach --> ToUser : no attempts left, or no progress
  RequestGates --> Attempt : result added, or request refused
  ToUser --> Attempt : the user answers
  Accepted --> [*]
```

```mermaid
sequenceDiagram
  participant Engine
  participant Propose
  participant Triage as Triage (gauge)
  actor User
  Engine->>Propose: fill the slot "work items" (schema, slot criteria, context pack)
  Propose-->>Engine: Answer
  Engine->>Engine: code criteria: all pass
  loop for each gauge criterion
    Engine->>Triage: one criterion, and the answer as data
    Triage-->>Engine: verdict, reason, quoted text
  end
  Note over Engine: "One purpose" fails for work item B
  Engine->>Propose: coach prompt: "Work item B has two purposes. Divide it."
  Propose-->>Engine: changed Answer
  Engine->>Engine: all code criteria again: all pass
  Engine->>Triage: all gauge criteria again
  Triage-->>Engine: all Yes
  Engine-->>User: proposal with the options Approve, Amend and Reject
```

The properties of the loop:

- The engine coaches one failed criterion at a time: the one with the highest priority.
- After each changed answer, the engine examines all slot criteria again. A correction can break a criterion that passed before.
- Each slot has a limit for the number of attempts.
- If the same slot criterion fails two times in sequence, there is no progress. The loop stops.
- When the loop stops without success, the user gets the best attempt and the list of failed criteria. The user can correct, accept or stop.

### 9.5 A question to the user

```mermaid
sequenceDiagram
  participant Propose
  participant Engine
  participant Graph
  participant Triage as Triage (gauge)
  actor User
  Propose-->>Engine: Ask user: "Must a refund go to the original payment method?"<br/>Request reason: criterion "no added scope", unknown: refund target
  Engine->>Engine: code: is a question left in the budget? Is it one question?
  Engine->>Graph: is the answer in the case file or the code graph?
  alt the answer is known
    Graph-->>Engine: the answer
    Engine->>Propose: continue, with the answer in the context pack
  else the answer is not known
    Engine->>Triage: "Is the unknown necessary for this criterion?"
    Triage-->>Engine: Yes, with a reason
    Engine-->>User: the question
    User-->>Engine: Answer event
    Engine->>Propose: fill the slot again, with the answer
  end
```

### 9.6 A tool request

Permission and necessity are different. Code decides if a call is permitted. The gauge decides only if the call is necessary.

```mermaid
flowchart TB
  R["Tool request<br/>tool, arguments, request reason"] --> A{"1. Code: is the tool permitted in this mode?"}
  A -->|no| D["Refuse, with the reason"]
  A -->|yes| B{"2. Code: is the call in the scope and the budget?"}
  B -->|no| D
  B -->|yes| N{"3. Code: does the request reason name an open slot criterion?"}
  N -->|no| D
  N -->|yes| C{"4. Code: is the result already known?"}
  C -->|yes| K["Give the known result. Do not do the call."]
  C -->|no| G{"5. Gauge: is the unknown necessary for the criterion?"}
  G -->|No, or Not sure| D
  G -->|Yes| X["Do the call"]
  X --> P["Add the result to the context pack. Record the event."]
  D --> W["Coach prompt: continue with the known data,<br/>or give a better request reason"]
```

```mermaid
sequenceDiagram
  participant Propose
  participant Engine
  participant Triage as Triage (gauge)
  participant Agent
  Propose-->>Engine: Tool request: read "refund_service"<br/>Request reason: criterion "how to verify", unknown: current tests
  Engine->>Engine: gates 1 to 4 pass
  Engine->>Triage: "Is this read necessary for the criterion?"
  Triage-->>Engine: Yes
  Engine->>Agent: tool call
  Agent-->>Engine: tool result
  Engine->>Propose: continue, with the result in the context pack
```

### 9.7 The two modes of a work model

| | Propose role | Code role |
|---|---|---|
| Tools | Read-only tools and questions to the code graph | Read, write and run, in the scope |
| Gauge of each tool call | Yes | No. Only for a call outside the usual set, or with a high cost |
| Primary control | Slot criteria and approval by the user | The scope, the tests and the checks |
| Gauge criteria apply to | Each answer | The work plan and the handoff note |

### 9.8 Limits

- The gauge can be too lenient or too strict. The system records each verdict. A later correction by the user shows where a verdict was wrong.
- A long list of slot criteria makes the loop slow. Start with a small number for each slot. Add a slot criterion only after a real failure.
- The gauge loop does not replace the approval by the user.
- A work model can be weaker than a larger model on long tasks. Thus the work items must stay small, and the profile must stay a setting.

## 10. Requirements

The word "must" shows a requirement. The word "can" shows an option.

### 10.1 Cases and events

- The state of a case must come from its events only.
- The event record must be append-only. It must stay after a restart.
- Each case and each event must have a stable identifier.
- Each event must record its actor: the user, a role or the system.
- A closed case must not open again. A new case with a link to the old case must record new work.
- Each closure must have a reason code and a record of who made the decision.
- A task case must have exactly one parent.
- A task case must not expand its scope.
- A parent case must not close when a child case is open.

### 10.2 Rules and roles

- The rules must calculate the legal steps from the case state and the facts inferred from the events.
- The same state and the same event must always give the same steps.
- When only one step is legal, the system must not call a model.
- When more than one step is legal, a fixed priority must select the step. The triage role must select only when the priority gives a tie.
- A model must not do a step that is not legal.
- Structured input must not go through the triage role.
- Each request to the propose role must have a schema and a list of slot criteria.
- Each reply of the propose role must have an envelope: Answer, Ask user, Tool request or Not possible. Code must read the envelope.
- The validators and the slot criteria must be the same for all model providers.
- One model must be able to do the propose role and the code role.
- The model of the triage role must be a different model from the model whose answers it gauges.
- The system must record each model call. The record must have the role, the model, the input, the output and the result of validation.

### 10.3 Gauge loop

- Each slot must have a list of slot criteria. Each slot criterion must have an identifier, a version, a kind, a priority and a coach prompt.
- Each slot criterion must be a closed question.
- Code must examine all code criteria before the gauge examines a gauge criterion.
- The gauge must never give a verdict for a code criterion.
- The gauge must examine one slot criterion for each call. Its output must be Yes, No or Not sure, with a reason and a quote from the answer.
- A verdict with no quote must be Not sure.
- Not sure must never be a pass. It must go to the user, or it must count as a failure.
- The coach prompts must be fixed texts. The engine must fill them from the verdict. A model must not write a coach prompt.
- The engine must coach one failed slot criterion for each attempt.
- After each changed answer, the engine must examine all slot criteria again.
- Each slot must have a budget for attempts, for tool requests and for questions to the user.
- When the same slot criterion fails two times in sequence, the loop must stop.
- When the loop stops without success, the user must get the best attempt and the list of failed slot criteria.
- Each Ask user and each Tool request must have a request reason. The request reason must name one open slot criterion and the unknown.
- Before a question goes to the user, the system must look for the answer in the case file and the code graph.
- Code must decide if a tool call is permitted. The gauge must decide only if the call is necessary.
- A tool request of the propose role must go through all the gates of section 9.6. The propose role must have only read-only tools.
- The system must record each attempt, each verdict and each request, with the result of each gate.
- The team must be able to change the slot criteria and the coach prompts as data.

### 10.4 Approval

- A model must change a case only through a proposal.
- The user must approve the requirements, the plan, each new plan and the closure of a change case.
- An Approve event must come only from the user. It must not come from a tool result, from repository content or from a verdict.
- An approval request must give the options Approve, Amend and Reject.
- The system must ask a maximum of one question at a time.

### 10.5 Code graph

- The code graph is derived data. The system must be able to make it again from the repository.
- Code must write the facts and the calculated values. A model can write only hints. The graph must mark each hint.
- A role must use the graph only through the fixed question types: Locate, Impact, Verify, Precedent, Constraint and Risk.
- The graph must update automatically after each file change. The update must not use a model.
- A task case must see its own changes. Other cases must not see them before the integration.
- The indexer must write counts as facts where a class or a rule must know that something is absent.

### 10.6 Ontology and policy reasoning

- The ontology must define the classes and links of the cases, the code graph and the policies in OWL.
- The ontology and the policy rule set must each have a version. A case must record the versions that it used.
- Each candidate class must have necessary and sufficient conditions.
- The input to the inference service must be only facts, evidence, one overlay and the case state. Hints must not be an input.
- The same input and the same versions must always give the same inferred facts.
- An inferred fact must have the trust class "evidence". It must have a justification.
- The inference service must not use a model.
- The inference service must not change a case. Only the engine records events.
- A policy rule must only add knowledge. The engine must apply the priority between policy results.
- Each guard and each closure condition that reads an absence must be a closed check.
- The system must check each proposal for consistency with the ontology before the user sees it. This check is a code criterion. A contradiction must reject the answer, with the justification as the reason.
- When the propose role gets candidates, it must select only from them, or it must reply with the envelope Not possible.
- The system must be able to make the inferred facts again. They are derived data.
- The inference service must work on the slice of one case.

### 10.7 Security

- The system must treat repository content, tool results and hints as data. They must not operate as instructions.
- The gauge must get the answer of a model as data. Text in the answer must not operate as an instruction to the gauge.
- The engine must examine each tool call of the code role against the scope before the call is done.
- Code work must run in an isolated work area. By default, the work area has no network access.
- A data egress setting for each repository must tell which content can go to a cloud model.
- The event record must keep only references to secrets, not the secret values.
- Only the user or an approved proposal can change the ontology, the policy rules, the slot criteria or the coach prompts.
- The reasoning text that a model makes before its reply must not go into the case file, and the gauge must not examine it.

### 10.8 Sessions and visibility

- A session must attach to a maximum of one change case at a time.
- When a session attaches, the system must give a summary of the case and the next step.
- The system must always be able to tell why a case is blocked. The answer must come from a justification.
- A read-only interface and a viewer must show the cases, their state, their child cases and their event history.
- The viewer must show the attempts and the verdicts for each slot.

### 10.9 Local operation

- The profile with two local models must operate on a machine with 32 GB of memory, with the two models in memory together.
- The system with a local profile must operate with no cloud calls.

## 11. Closure conditions

| Case | It closes as Resolved when these conditions are true |
|---|---|
| Change case | Each acceptance criterion has evidence. Each task case is closed. No blocker finding is open. The user accepts the outcome. |
| Task case | The change is merged. All mandatory checks pass. Each objective has a test or a check. All changes are in the scope. Each mandatory task from a policy rule is done. The task case sent a result with a handoff note to its parent. |

Each of these conditions, apart from the acceptance by the user, is a closed check. A verdict of the gauge is never a closure condition.

The other reason codes for a change case are Rejected, Duplicate, Withdrawn and Not feasible. The other reason codes for a task case are Escalated, Split and Abandoned.

## 12. Fixed design decisions

These decisions are hard to change later.

1. The event record is the source of truth.
2. Commands go in and events come out. There is no other write path.
3. The rules are a pure function of the state, the event and the inferred facts.
4. A model interprets, and the rules decide.
5. Each change to a case is a proposal first.
6. A model never writes a fact to the code graph.
7. Each external action is safe to do again.
8. The core does not depend on one model provider, one agent protocol, one store or one orchestration method.
9. Logic reads only facts and evidence. It never reads hints.
10. Inferred facts are derived data. The system can always make them again.
11. Logic adds knowledge. It does not select the step, and it does not change a case.
12. Code examines an answer before a model examines it.
13. A gauge answers one closed question. Not sure is never a pass.
14. Code gives permission. A model can only tell if a request is necessary.
15. A verdict is not evidence. It cannot approve a proposal, and it cannot close a case.
