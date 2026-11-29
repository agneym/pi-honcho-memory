---
"@agney/pi-honcho-memory": patch
---

Save each pi message to Honcho once. `agent_end` can carry the session's whole active context (oh-my-pi passes it on every model loop), and every one was saved again, so a session's Honcho history grew by the entire conversation on each turn. Messages are now tagged with `metadata.pi_message_id` (role plus pi's message timestamp) and only messages Honcho does not hold yet are sent; after a restart, resume, fork, or a save whose response was lost, the ids are looked up in Honcho before sending. Repeated identical text is still saved each time it is said. Saves are also split into batches of at most 100 messages, Honcho's limit per call, so a long session no longer fails to save at all.
