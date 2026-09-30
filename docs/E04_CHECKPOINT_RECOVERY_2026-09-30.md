# E04 checkpoint recovery

E04 `eps_V3F1-S0w`, run `prun_UmUqkhFV`, stopped at 5/8 selected videos.
SH006 waited on a failed native image receipt although a later successful, current-input image existed. SH008 waited on an old asset image receipt although the exact referenced door asset had already been approved. SH007 repeatedly rejected a successful inventory report whose visible quotations used short names instead of canonical mounted asset names.

Reconciliation now checks concrete local evidence before provider backoff. It retires an obsolete asset wait only for the exact referenced, approved item with an existing file. A keyframe checkpoint may reconnect the latest successful image only when its source signature, output asset/job ownership, shot, file and rejection state match. Queued/running/cancelled work is preserved. Normal continuity checks, visual QC and selection still run. Existing recovery counters and original run IDs are retained; reconciliation creates no image or video job.

Inventory may propose a canonical mounted name with a literal visible short-name quote only when every required item type has one current mount. Dialogue-only quotes, missing evidence, multiple versions, explicit distinct identities and mixed scene-binding proposals are rejected. These proposals require a separate, exact-request text audit before coverage is recorded. Negative, stale or mismatched audit receipts do not release the gate. No global aliases, narrative edits or new assets are applied.

Validation: targeted scheduler and asset-discovery regressions include future backoff, approved assets, candidate adoption, stale/newer-live/cancelled/live jobs, positive/negative independent audits, dialogue-only evidence, missing mounts, variants and explicit distinct identities. Production acceptance and the release verification result are recorded separately in `C:\Starforge\shared\logs`.
