# Generated fixtures

Written by `fixtures/validate/generate-generated.mjs` from the real T3 Code
schemas (no hand-made payloads). Do not edit by hand: rerun the script.

Every `*.json` except `manifest.json` is a complete RPC frame (a `Chunk`)
or a raw payload (a domain event, a turn item, or the HTTP history page);
`manifest.json` names the RPC method of each frame.

## Files

- `event-thread.created.json`
- `event-member.json`
- `event-thread.visit-recorded.json`
- `event-run.background-work-cancelled.json`
- `event-node.updated.json`
- `event-subagent.updated.json`
- `event-provider-session.detached.json`
- `event-runtime-request.updated.json`
- `event-message.updated.json`
- `event-turn-item.updated.json`
- `event-plan.updated.json`
- `event-checkpoint-scope.created.json`
- `event-checkpoint.rollback-requested.json`
- `event-context-transfer.created.json`
- `event-context-transfer.updated.json`
- `shell-synchronized.json`
- `shell-snapshot-required.json`
- `shell-cursor.json`
- `shell-project.updated.json`
- `shell-project.removed.json`
- `shell-thread.updated.json`
- `shell-thread.patched.json`
- `shell-thread.removed.json`
- `thread-synchronized.json`
- `thread-snapshot.json`
- `thread-event.json`
- `thread-text-delta.json`
- `thread-text-delta.json`
- `thread-text-delta.json`
- `turn-item-notification.json`
- `turn-item-user_message.json`
- `turn-item-assistant_message.json`
- `turn-item-reasoning.json`
- `turn-item-proposed_plan.json`
- `turn-item-todo_list.json`
- `turn-item-user_input_request.json`
- `turn-item-file_change.json`
- `turn-item-command_execution.json`
- `turn-item-file_search.json`
- `turn-item-web_search.json`
- `turn-item-approval_request.json`
- `turn-item-checkpoint.json`
- `turn-item-run_interrupt_request.json`
- `turn-item-run_interrupt_result.json`
- `turn-item-system_notice.json`
- `turn-item-error.json`
- `turn-item-compaction.json`
- `turn-item-handoff.json`
- `turn-item-fork.json`
- `turn-item-thread_created.json`
- `turn-item-secret_request.json`
- `turn-item-link_request.json`
- `turn-item-feedback_request.json`
- `turn-item-handoff_request.json`
- `turn-item-subagent.json`
- `turn-item-dynamic_tool.json`
- `thread-snapshot-visible-turn-items.json`
- `thread-turn-item-user-message-event.json`
- `thread-text-delta-message.json`
- `thread-text-delta-turn-item.json`
- `thread-text-delta-plan.json`
- `shell-thread-archived.json`
- `shell-thread-removed.json`
- `shell-thread-patched.json`
- `history-page.json`

## Not generated

- domain event thread.pull-request-link-updated: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.activ
- domain event run.created: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" | "threa
- domain event run.updated: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" | "threa
- domain event run.output-submitted: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered"
- domain event run-attempt.created: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" 
- domain event run-attempt.updated: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" 
- domain event ?: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" | "thread.tags-upd
- domain event provider-thread.updated: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reorder
- domain event provider-turn.updated: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered
- domain event checkpoint.captured: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" 
- domain event context-handoff.updated: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reorder
- shell item snapshot: Expected a value greater than or equal to 1 at ["snapshot"]["schemaVersion"]
- thread item unknown-event: Servers never send unknown thread events.
- user input request: Expected "thread.archived" | "thread.unarchived" | "thread.deleted" | "thread.settled" | "thread.unsettled" | "thread.snoozed" | "thread.unsnoozed" | "thread.pinned" | "thread.auto-settle-set" | "thread.unpinned" | "thread.pin-reordered" | "thread.active-reordered" | "thread.tags

