# Isolated local Android signer fixture

Private phone trials need a fresh TEST-only client/provider namespace without changing existing accounts or grants. The optional `fathomFixture` build type initialises from debug, uses dependency fallback debug and suffix `.fathomfixture`, and labels the client Fathom (Signet fixture). The application id is `org.fathom.trial.fathomfixture`; namespace and MainActivity are unchanged. Default build commands, ordinary main/debug/release manifests, normal `.debug` suffix and release signing rules remain unchanged. No runtime, key-selection, permission, scheduler, first-run or harness behavior changes for this packaging option.

Its own manifest queries both the existing debug signer and `app.mysignet.fathomfixture`, in addition to the unchanged main canonical query. The canonical-first pin order remains unchanged. The separate Signet fixture must be supplied through its maintainer with public APK certificate verification. Configure only the existing `fathomDebugSigner=app.mysignet.fathomfixture:<verified public SHA256>` setting. A visible trusted canonical signer can still win; a configured fixture pin does not force selection. No existing app may be hidden, disabled, uninstalled or have its grant replaced to manufacture isolation.

After normal real-adapter Android assets, the exact native task is `:app:assembleFathomFixture`, with separate resource allocation. Do not use aggregate native tasks. No private CA or external release signing input is used: clear ambient `FATHOM_DEBUG_CA`/`FATHOM_SIGNING_PROPERTIES` and explicitly pass empty `fathomDebugCa`/`fathomSigningProperties` properties so user Gradle defaults cannot introduce them. The unchanged global preBuild hook may generate ordinary debug network resources; their absence from the fixture APK must be inspected, not inferred from source-set naming.

Original fixture source tests preserved exact ordinary main/debug query contracts and pinned the then-two permitted suffix/build blocks. The explicit recovery variant below extends the allowlist by one exact named block; arbitrary additional suffix sites remain refused. Kotlin also checks the actual compiled variant id/debug status/pin map. No original test is skipped or waived. Independent source review closed with no Blocker, Major or minor. At the original pretrial checkpoint this combined source was unrun: full JavaScript/static checks, exact variant JVM/assembly, effective DEBUG/SDK certificate/pin map, merged queries/provider authorities/labels, default relays/real assets/no fake signer and no custom CA resources remain outstanding.

This packaging option grants no installation, identity/grant creation, publication, owner acceptance or main integration. Those require the existing exact source/artifact and phone coordination rules. An ordinary new app-wide TEST grant and actual setup/signing evidence remain separate from the unchanged three-waiting-step timing harness. No public API provides an atomic dialog-handle/caller/full-key tuple; any controlled same-call subject inference must state its premises and stop on ambiguity. A partial fixture is retained on failure rather than reset.

## Separate disposable recovery namespace

The 12 November recovery rehearsal adds explicit `fathomRecovery`, derived from
debug, suffix `.recoveryfixture`, label `Fathom (Recovery TEST)`. It has its own
query/label resources with the same permitted fixture/debug signer visibility;
ordinary debug, release and the retained fixture keep their exact identities.
Use `:app:assembleFathomRecovery` and `:app:testFathomRecoveryUnitTest` after
real-adapter assets, with the same explicit debug signer pin and empty CA/signing
inputs. This is a named TEST package for a new disposable identity, not an
alternate copy of either working adult or the child. Artifact and physical
recovery proofs must identify it separately. See [release notes](m5-release.md#disposable-recovery-rehearsal-variant-12-november).
