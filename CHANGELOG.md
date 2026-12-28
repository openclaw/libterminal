# Changelog

All notable changes to `@openclaw/libterminal` will be documented in this file.

## Unreleased

### Changed

- Copy only the terminal output a subscriber can keep when it reconnects. Replay still preserves chunk boundaries and gives each subscriber independent bytes.

## 0.5.1 - 2026-12-22

**Highlights:** A native PTY with an empty or missing `cwd` ran in the caller’s directory. `spawnLocalPty` now rejects the request before starting the command.

### Fixed

- Reject missing or blank PTY commands, working directories and terminal hub URLs before launch. Reject blank Ghostty WASM URLs while keeping the default when omitted.

### Changed

- Print usage or the package version for the stream benchmark without starting measurements. Refresh transitive build and test dependencies within the two-day cooldown.

## 0.5.0 - 2026-12-21

**Highlights:** Decode terminal frames and control payloads directly from `DataView` and typed arrays, drop stale frames after reconnects, and cancel startup while Ghostty loads. Linux CI now uses Node.js 26.15.1 for the CVE-2026-143945 fix.

### Fixed

- Decode frames and fixed-size control payloads from their actual byte ranges, including offset views and buffers with custom properties.

- Capture the actual byte window of typed arrays and DataViews in browser and Worker WebSocket adapters, including foreign-realm inputs.

- Deliver WebSocket ArrayBuffers from other JavaScript realms as owned binary messages in the browser hub and Worker bridge.

- Drop queued hub frames when looking up the handler closes or replaces the connection. Skip reconnect timers cancelled while reading the retry policy.

- Ignore delayed frame conversions and queued socket callbacks from retired hub connections when a transport object is reused.

- Cancel terminal creation promptly while Ghostty is loading and preserve the caller’s abort reason. Other callers can still use the shared runtime load.

- Reduce copying when small writes displace old terminal output or a subscriber drains a long queue.

- Keep shared stdin in raw mode and flowing until its last terminal attachment ends, including when stream hooks attach a replacement or throw during cleanup. Cancellation during attachment setup closes the terminal once. An output iterator that fails to open leaves idle stdin ready for its next consumer.

- Bound cancellation and failure handlers during long-running terminal stream and stdio attachments.

- Reject unpaired surrogates in session IDs before UTF-8 encoding can change their identity.

- Reject session IDs whose code-unit count already exceeds the configured byte limit before allocating their UTF-8 encoding.

- Frame and copy the same payload extent even when the typed array shadows its length or a shared buffer grows concurrently. Reject lengths that do not fit the wire field.

- Encode the validated frame tag and terminal dimensions even when caller-supplied getters change their values.

- Decode session IDs and JSON payloads from resizable byte buffers in browsers. Decoded terminal payloads retain their original backing buffer.

- Keep the exported terminal wire tags and subscription flags immutable across package consumers.

- Use the actual byte view for replay tails, subscriber capacity and batch flush thresholds, including typed arrays with custom properties.

- Preserve pending output reads and buffered chunks when byte capture fails.

- Keep the replay buffer’s byte limit fixed after validation, including for JavaScript callers.

- Check fanout subscriber admission after reading replay options so a failed or reentrant subscription cannot leave an unreachable queue.

- Preserve stream read and write failures and cancellation when removing the abort listener throws. Ghostty controller attachments also preserve those outcomes when detaching the caller’s signal fails.

- Release partially installed abort listeners when attaching terminal streams or local stdio fails. Return an acquired source iterator without delaying the original setup error. Detached iterator cleanup after setup failure or stdio cancellation observes rejections even if the promise overrides its catch method.

- Keep the stream constructors and attachment function local to each evaluated stream entry. The browser entry still forwards the canonical stream attachment function.

- Flush accepted publisher writes when abort listener removal fails, and let a later stop retry removal. Reentrant stops wait for the same pending writes. A sink rejection still clears buffered writes and retains its original error if listener removal also fails.

- Keep batch publisher cancellation attached to the signal checked during construction. Honor abort during listener installation and release partially installed listeners on failure.

- Release a batch publisher's abort listener when its sink fails.

- Honor batch flush intervals longer than the maximum native timer delay and cancel the pending wake when a clock read flushes or stops the publisher.

- Release a batch timer if registering it flushes or stops its batch, while preserving the timer for any replacement batch.

- Report failures from overridden automatic batch flush and stop methods through `onError`, including synchronous throws.

- Schedule later batch writes after a timer-triggered flush override rejects or defers delivery.

- Honor close and reconnect requests made while resolving the hub URL or acquiring its socket. Drain reentrant requests in call order and yield between large batches so a synchronous retry loop can recover.

- Skip the hub open callback when sending Hello closes or replaces the connection.

- Preserve hub close events when a socket is retired during listener setup.

- Retire a partially configured hub socket so failed listener registration cannot block reconnect or deliver stale events.

- Detach hub event listeners from sockets after peer closure or connection replacement.

- Count acknowledged output bytes before a WebSocket send can transfer the buffer.

- Settle pending WebSocket control checks on close so an unresolved verifier cannot keep queued input or bridge completion waiting.

- Close an open WebSocket peer before releasing its listeners when the other socket is already closed at startup, even if rechecking that socket throws.

- Preserve caller and error close metadata when releasing the last bridge listener would close a socket. Attempt both sockets even if one readiness getter throws.

- Retire the WebSocket bridge before forwarding a peer close so a reentrant close is delivered once and completion settles if peer inspection throws.

- Ignore message capture outcomes from a retired WebSocket bridge.

- Roll back partial WebSocket bridge registrations and finish teardown when a host listener remover throws.

- Close the Worker bridge and report capture failures when a transport delivers a detached buffer.

- Read blob-like WebSocket payload methods once and call them with their original receiver.

- Preserve inherited status and status text when building Worker asset responses, and read caller headers once.

- Omit empty PTY notifications from the output iterator so they cannot accumulate outside its byte limit. The output callback still receives each notification.

- Deliver PTY cancellation that occurs while the abort listener is being installed and release the spent listener before returning the session.

- Reject PTY setup and retry cleanup if the driver throws during cancellation. Avoid sending a second kill when the driver already accepted cancellation.

- Ignore retained PTY data and abort listeners after setup fails, so a later abort cannot kill the child twice.

- Settle PTY exit and release both driver subscriptions when abort-listener removal throws or the child exits during abort registration.

- Observe PTY exit and release subscriptions when an injected driver reports exit during registration.

- Reject PTY resize requests after the process exits, including exits observed while reading the proposed dimensions.

- Pass the validated dimensions to PTY and renderer operations when a caller changes its size object or supplies getters.

- Preserve a non-leading UTF-8 byte-order mark written to a local PTY after a split malformed sequence.

- Restore stdin flow even when a terminal rejects raw mode restoration.

- Restore raw mode, release the output iterator, and remove listeners after partial stdio setup failures.

- Stop pulling terminal output and starting stdout writes as soon as a stdio attachment is interrupted.

- Suppress queued stdin writes and resize notifications after a stdio attachment observes a stream error.

- Recheck stdio interruption after host property reads and before invoking terminal write or resize callbacks.

- Keep cancelling an active local stdio attachment when looking up or calling the terminal’s close method throws.

- Preserve local stdio cancellation when looking up or calling the output iterator’s return method throws.

- Keep the default Ghostty runtime distinct from explicit WASM URLs and resolve relative browser URLs against the document base when the request starts.

- Read an injected Ghostty module once so the browser loader initializes the module selected by the caller.

- Read the initial renderer size once when opening a Ghostty terminal.

- Ignore renderer input and resize callbacks already in dispatch when a terminal is disposed.

- Preserve OSC query and replay ordering when a color lookup synchronously observes more terminal output.

- Preserve default-color queries split across long OSC fields while bounding retained parser state.

- Release both browser controller attachment listeners after failed registration or teardown. Preserve the registration error on setup failure and the first removal error during teardown. Honor cancellation that occurs while either listener is being installed, reading the winning reason once.

- Release the fit addon and terminal when loading the addon or opening the renderer fails.

- Release the remaining browser renderer handles when a disposer throws and preserve startup failures during rollback.

- Remove the renderer abort listener from its original signal and release renderer handles even if listener removal fails.

- Preserve fit addon identity and its original disposer when a browser runtime declares who owns the addon after loading.

- Keep the exported Ghostty asset paths immutable so Node and Worker consumers use the same routes and MIME types.

- Decode iterated terminal text before the producer can reuse a chunk, preserving UTF-8 characters across chunk boundaries.

- Preserve split UTF-8 characters when `terminalText` reads resizable byte windows in a browser.

- Keep a non-leading byte-order mark after malformed UTF-8 when `terminalText` decodes split chunks.

- Leave terminal output untouched when collecting at most zero chunks.

- Reject non-finite delays, overflowing clock advances and positive delays below the current clock resolution.

- Keep the manual test clock monotonic when a timer callback advances it recursively.

- Keep the published entrypoint list stable when shared among testing helpers.

### Added

- Add an opt-in composed stream benchmark with byte-parity checks and per-child wall, CPU, and RSS observations.
- Add a manual hosted full-stream measurement workflow with validated raw JSON artifacts.

### Changed

- Run the Linux Node.js 26 CI checks on 26.15.1 to include the fix for CVE-2026-143945.

- Refresh CI, release and benchmark tooling with Node.js 22.24.0 and 24.24.0, pnpm 11.29.1 and TypeScript 7.1. Isolate the packed consumer check from enclosing TypeScript configurations.

- Refresh Oxfmt, Oxlint, tsdown, Vite, WebSocket test tooling, and the paired CodeQL actions while preserving runtime floors, optional peers, and the two-day cooldown. (#183, #184, thanks @dependabot[bot])

- Refresh mature test, lint, formatting, and bundling dependencies and update actions/setup-node to 7.2.0 while preserving the two-day cooldown and pnpm 11.28.6. (thanks @dependabot[bot])

- Refresh browser-test, formatting, lint, and build tooling under the two-day cooldown; align pnpm 11.28.6 across validation, release, and benchmark provenance, and update CodeQL to 4.39.3. (#160, #162, thanks @dependabot[bot])

- Update pnpm/action-setup to 6.1.1 and paired CodeQL initialization and analysis actions to 4.39.2, keeping the project on pnpm 11.28.4. (#156, thanks @dependabot[bot])

- Refresh formatter, lint, and build tooling to oxfmt 0.76.0, Oxlint 1.91.0, and tsdown 0.23.5 while preserving the two-day dependency cooldown. (#157, thanks @dependabot[bot])

- Update Vitest and its coverage provider to 5.1.0 and refresh Oxlint, retaining the two-day dependency cooldown and supported Node.js versions. (#154, thanks @dependabot[bot])

- Route the GitHub issue chooser's community link through OpenClaw's Discord redirect with a repository placement tag.

## 0.4.0 - 2026-11-03

**Highlights:** Make renderer integration optional, expose renderer-neutral streaming, and preserve terminal identity, cancellation, ordering, and flow control across adapters.

### Fixed

- Preserve explicitly null cancellation reasons in browser terminal startup and Node PTY creation.

- Recheck whether the application still needs a terminal hub connection when a delayed reconnect fires.

- Split large Worker output acknowledgements into decodable chunks so flow-control accounting stays valid above one MiB.

- Complete fanout delivery and teardown before event callbacks, preserving output order during reentrant publication and closing all subscribers when callbacks throw.

- Preserve leading U+FEFF characters in terminal session IDs instead of routing frames under a different identity.

- Discard queued stdio input when an attachment ends or fails, while still restoring the terminal without waiting for an active write.

### Changed

- Make Ghostty a pinned optional peer: renderer users install `ghostty-web@0.4.0`; stream/protocol-only installs no longer pull it in. Preserve embedded Worker assets.
- Export the existing renderer-neutral `attachTerminalStream` from `/stream`, preserving `/browser`, with an xterm example and package/type/bundle footprint checks.

- Run full CodeQL scans daily instead of on every main push, preserving PR and manual analysis and protecting active scheduled scans from cancellation.
- Refresh Node.js types, tsdown, and WebSocket test tooling while preserving the dependency cooldown and supported Node.js versions. (#139, thanks @dependabot[bot])

## 0.3.11 - 2026-11-01

**Highlights:** Preserve cancellation and terminal bytes across browser, Worker, and hub teardown; reduce buffer and asset overhead; ship focused integration guides.

### Fixed

- Reject browser terminal creation with the caller's abort reason when a startup callback cancels, disposing the terminal instead of returning a closed controller.
- Capture mutable Worker bridge message bytes before queuing either direction so transport buffer reuse cannot corrupt terminal input or output.
- Stop queued hub frame delivery immediately when the caller closes, including while the native WebSocket close handshake is pending.

### Changed

- Shorten the README, move integration details into a linked usage guide, and include the guides in the published package.

- Compact overflowed replay and subscriber buffers once per append instead of repeatedly shifting retained chunks.
- Reuse owned single-chunk batches without an extra byte copy and share byte concatenation with the testing helpers.
- Count close-reason UTF-8 byte widths without allocating an encoded buffer for every character.

- Resolve only the requested Node Ghostty asset, avoiding directory scans for module, WASM, and unknown asset paths.
- Avoid intermediate asset byte copies when creating Worker Ghostty responses while preserving isolated response bodies and asset reads.

- Run CodeQL when a draft pull request becomes ready for review so its draft-only skip cannot leave the ready pull request unscanned.
- Refresh tsdown and the type-aware lint tooling, including compatible transitive build dependencies, while preserving the two-day cooldown and supported Node.js versions.
- Update the paired CodeQL initialization and analysis actions to 4.39.1 and the default scanner bundle to 2.27.3. (#117, thanks @dependabot[bot])
- Require patched Vite 8.3.5 for the test server so automatic peer resolution cannot select versions affected by the launch-editor and file-serving security advisories.
- Refresh formatter, linter, and Playwright tooling, and align local, CI, and release setup on pnpm 11.28.4 while preserving the two-day cooldown and supported Node.js versions. (#116, thanks @dependabot[bot])

- Use fixed Node.js patches for build, CI, and release tooling to reject the disclosed eMudhra incident keys.

- Update Vitest and its V8 coverage provider to 5.0.5 and the paired CodeQL actions to 4.39.0, preserving supported runtimes and the dependency cooldown. (#112, #113, thanks @dependabot[bot])
- Run macOS CI on the Apple Silicon Xcode 27 image while preserving the supported Node.js versions and package targets.

## 0.3.10 - 2026-10-16

**Highlights:** Fix a source-map denial-of-service vulnerability in the test toolchain and refresh development and release tooling.

### Fixed

- Update the test toolchain's transitive source-map-js dependency to 1.2.2 to fix the indexed source-map denial-of-service advisory GHSA-68fv-2mgg-jv7q.

### Changed

- Update oxfmt to 0.73, oxlint to 1.88, and pnpm to the stable 11.28.2 patch, align dependency ranges with the lockfile, and add a safe manual release check for validating tooling updates without publishing. (thanks @dependabot[bot])
- Update the GitHub App token action to 3.3.0 while preserving repository-scoped dispatch and comment permissions. (#106, thanks @dependabot[bot])
- Update the pinned CodeQL initialization and analysis actions to 4.38.3 and the default scanner bundle to 2.27.2. (#105, thanks @dependabot[bot])
- Update oxfmt to 0.72, oxlint to 1.87, and actions/setup-node to 7.1 while preserving the dependency cooldown and supported runtime floors. (thanks @dependabot[bot])
- Refresh Node.js types and transitive build tooling, and align Vitest dependency ranges with the locked patch release while preserving the two-day dependency cooldown and supported runtime floors. (#100, thanks @dependabot[bot])

## 0.3.9 - 2026-10-03

**Highlights:** Complete terminal teardown without losing close metadata, duplicating sink failures, or exposing delayed stream errors.

### Fixed

- Finish a worker bridge when either socket is already closed, close the remaining peer, and do not start the control timer.
- Report a batch publisher sink failure once when another batch is already queued behind that same failure.
- Drop stdout listeners when a pending stdio write fails because the stream is already closed, so the finished attach does not keep that session alive.

- Use one shared autoreview installation from `openclaw/agent-skills`; repository entrypoints now receive upstream fixes without copied helpers or test suites.

## 0.3.8 - 2026-10-01

**Highlights:** Keep failed stdio attachments protected from late stdout errors until pending output settles.

### Fixed

- Keep the stdout error listener until a failed attach finishes a pending write, so a later broken pipe stays inside that attach.

### Changed

- Refresh oxfmt, oxlint, Node.js and WebSocket types, WebSocket test tooling, and Vitest with its matching V8 coverage provider while preserving the two-day dependency cooldown and supported runtime floors. (#90, thanks @dependabot[bot])
- Refresh Node.js types, Vitest and its V8 coverage provider, type-aware lint tooling, WebSocket test tooling, CodeQL, and pnpm 11 while preserving the supported runtime floors. (#87, #88, thanks @dependabot[bot])

## 0.3.7 - 2026-09-22

**Highlights:** Preserve terminal bytes across buffer reuse and keep browser stream cleanup cancellable without losing the original error.

### Fixed

- Capture hub message and stdio input bytes before queuing delivery so immediate producer buffer reuse cannot drop frames or corrupt terminal input.
- Keep browser stream cleanup cancellable and preserve the original read/write error when iterator cleanup throws synchronously, matching asynchronous cleanup behavior.
- Own copied terminal bytes so Node.js `Buffer` reuse, replay snapshot edits, and subscriber mutations cannot corrupt streaming output or testing-helper recordings; isolate normalized hub frames from transport-owned `Buffer` and `ArrayBuffer` storage.

### Changed

- Expand Ghostty browser validation across Node and Worker assets with input, resize, fitting, disposal, sustained-output checks, and reproducible runtime baselines ahead of the gated v1.4 upgrade. (#41, thanks @vincentkoc)

## 0.3.6 - 2026-09-13

### Fixed

- Stop buffered browser stream output as soon as attachment cancellation is observed, including already-aborted signals and ready-read races.
- Restore stdio promptly when aborting pending writes, resizes, or cleanup; suppress queued input after abort and handle late stdout write errors.
- Stop queued Worker bridge forwarding after teardown, including pending payload conversions and control checks, and avoid starting control timers after failed setup.
- Keep replacement fanout subscriptions alive when a stale handle or overflow callback closes an earlier subscription with the same ID.
- Keep dependency updates compatible with Dependabot by pinning pnpm 11.26.0 without the extra native-binary bootstrap download.

### Changed

- Refresh Vite to 8.3, Lightning CSS to 1.33, and PostCSS to 8.5.28; deduplicate Rolldown while preserving the two-day dependency cooldown.
- Refresh transitive build tooling while preserving the two-day dependency cooldown.
- Validate Node.js 26 in CI alongside the existing Node.js 22 and 24 cross-platform checks.
- Refresh Node.js types, oxfmt, and oxlint while preserving the two-day dependency cooldown.
- Update pinned CodeQL analysis actions to 4.38.0. (#62, thanks @dependabot)
- Complete Vitest 5 validation with the matching V8 coverage provider, a documented coverage command, and coverage reporting in Node.js 24 CI; keep the existing Node.js 22/24/26 checks and development exclusion of Node.js 25.

## 0.3.5 - 2026-09-07

**Highlights:** Close terminal hub connections reliably when callers supply invalid WebSocket close codes or oversized reasons.

### Fixed

- Prevent `TerminalHubClient.close()` from leaking sockets when native WebSocket rejects a close code or reason; preserve valid reason text and report final teardown failures. (#60, thanks @SebTardif)

### Changed

- Refresh browser validation to Playwright 1.63 and update pnpm to 12.3.4 with its pnpm 12-compatible setup action, preserving the two-day dependency cooldown.
- Refresh the transitive nanoid dependency to fix its custom-generator infinite-loop advisory in the development toolchain.

## 0.3.4 - 2026-09-05

### Changed

- Refresh the build and test toolchain to tsdown 0.23, Vitest 5, and pnpm 12 while preserving the two-day dependency cooldown; development now requires Node.js 22.18+, 24.11+, or 26+.
- Refresh oxfmt, oxlint, Node.js types, and transitive development dependencies. (#56, #57, thanks @dependabot)

## 0.3.3 - 2026-08-31

### Changed

- Refresh development dependencies, pnpm, and the pinned CodeQL action while preserving the two-day dependency cooldown.

### Fixed

- Handle stdout errors, including EPIPE, in `attachLocalStdio` so closed pipes reject the attachment and restore stdio instead of crashing the process. (#54, thanks @SebTardif)
- Stop `BatchPublisher` from copying and buffering output after a sink failure, preventing unbounded memory growth after transport closure. (#55, thanks @SebTardif)
- Route stdin stream errors through `attachLocalStdio` failure handling so pipe errors reject the attachment and restore stdio instead of crashing the process. (#50, thanks @SebTardif)

## 0.3.2 - 2026-07-15

### Fixed

- Add a bounded, replay-safe browser responder for OSC 10-12 default-color
  queries while Ghostty's WASM handler lacks those replies.
- Accept npm 12's keyed `npm pack --json` output during package validation.
- Harden release and runtime validation for portable typechecking, browser smoke
  coverage, Ghostty asset discovery, and local stdio cleanup.
- Pin dependency automation to the public npm registry so public scoped packages
  do not resolve through GitHub Packages.

## 0.3.1 - 2026-06-19

### Fixed

- Validate PTY buffering before process creation, serialize local stdin writes,
  and suppress abort-only iterator cleanup rejections.
- Keep terminal hub message ordering scoped to each WebSocket connection and
  release browser terminal abort listeners on disposal.
- Trim fragmented terminal replay iteratively instead of recursing.
- Generate Worker Ghostty assets atomically and validate packed packages without
  Windows shell argument reconstruction.
- Require protected semantic release tags for trusted npm publishing and fail
  closed when npm registry lookups fail for reasons other than an unpublished
  version.

## 0.3.0 - 2026-06-19

### Added

- Add an optional Worker-safe Ghostty asset export for serving the pinned
  browser module, WASM, and browser-external shim without application-local
  asset generation.

## 0.2.0 - 2026-06-19

### Added

- Add a browser terminal hub client with terminal protocol framing, ordered
  binary message delivery, and opt-in reconnect scheduling.

## 0.1.2 - 2026-06-18

### Fixed

- Fix release-tag ancestry validation after `main` advances.
- Run the Ghostty browser smoke test before publishing.
- Verify exported declarations and keep pack-check archives out of the repository root.
- Include release scripts in TypeScript checking.

## 0.1.1 - 2026-06-17

### Changed

- Update the TypeScript native-preview development toolchain.
- Update pinned checkout and pnpm setup GitHub Actions.

## 0.1.0 - 2026-06-17

### Added

- Publish terminal protocol v2 codecs and canonical golden vectors.
- Add bounded terminal replay, fanout, batching, and slow-subscriber policies.
- Add read-only-by-default Ghostty browser terminal integration.
- Add optional `node-pty` adapters, local stdio lifecycle helpers, and Ghostty
  asset serving for Node.js.
- Add ordered Worker-compatible WebSocket bridging with fail-closed control
  revalidation and acknowledgement accounting.
- Add product-supplied WebSocket close-reason sanitization.
- Export canonical Ghostty asset paths for Node.js consumers.
- Add reusable terminal, WebSocket, byte, and clock test doubles.

### Fixed

- Preserve caller abort reasons when Ghostty loading is cancelled.
- Close browser stream sources when terminal writes fail.
- Reject JSON values that cannot produce a valid protocol payload.
- Reject invalid unsigned 32-bit subscribe fields instead of coercing them.
- Reject unsupported terminal message types before encoding rather than
  allowing byte coercion.
- Run optional Droid autoreviews from a neutral directory with tools disabled
  so reviewed-repo instructions and configuration cannot affect the reviewer.
- Strip ambient credentials from autoreview subprocess environments.
- Disable reviewer tools and web search unless an engine can enforce a
  repository-scoped read jail.
- Reject oversized review inputs instead of issuing clean verdicts over
  truncated bundles.
- Remove absolute checkout paths from autoreview prompts and bound the final
  aggregate prompt.
- Allow subscribe payloads to request service-selected dimensions with zero
  columns and rows while keeping resize validation strict.
- Always restore local stdio listeners, flowing state, and raw mode when
  terminal output ends, aborts, or iterator cleanup fails.
- Restore local stdio state when the initial terminal resize fails.
- Propagate initial and later asynchronous terminal resize failures through
  stdio cleanup.
- Flush buffered PTY input decoder state exactly once before local session
  teardown.
- Wait for queued WebSocket bridge forwarding to settle before reporting bridge
  completion.
- Align the declared Node.js engine range with the engine-strict locked
  toolchain.
