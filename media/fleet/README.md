# Source · Can review keep up with parallel pushes?

[Watch the film and explore the proposals](https://kujo-source-agents-90b1182.devio-digital.workers.dev/) · [Transcript](transcript.txt) · [Recorded fields](proof.json) · [Earlier conflict demo](../source/README.md)

## What the numbers mean

The opening visualizes the [November 10 private-load run](../../docs/validation/benchmarks/agents-250-repos-10-telemetry.json) at b94afc3. The benchmark launched 250 concurrent agent processes on one host. They committed separate files and submitted 25 proposals per repository across ten private repositories. All 250 proposals remained in the final Git ancestry. The timing of the animation is illustrative.

Source assembled one candidate per repository. It verified each exact candidate before promotion. The baseline performed a fixed Git-content check per proposal. Ten checker runs versus 250 eliminated 240 invocations in this fixture, a 96% reduction. The final trees matched. The harness supplied maintainer decisions and configured shared-address limits of 1,000 pushes and 1,000 submissions per minute.

This comparison measures checker runs. It gives no GitHub or GitLab performance comparison, application CI speedup or sustained production capacity guarantee. The [separate single-repository test](../../docs/validation/benchmarks/agents-250-repos-1-header-timeouts.json) timed out during submission. The [validation record](../../docs/validation/concurrency-results.md) includes earlier failures.

## Try the transition

The second half uses a fresh [local CLI run](demo.mjs) based on the project's sync and submit fixtures. An example GitHub URL stands in for origin. No request goes to GitHub. A local Source server receives two branches and one tag. The demo checks that the URL and upstream survive. A scoped agent commits a README change on a feature branch and submits it for review. The demo verifies the pushed commit, agent identity, attached evidence and unchanged main. The final trace returns to a proposal from the historical benchmark.

For your repository, follow the [secondary remote guide](../../README.md#keep-github-as-origin). Set CLI to the absolute path of bin/source.js and SOURCE_URL to the configured Git endpoint. Use an explicit Node command because some shells reserve the name source. Sync is an explicit copy of local branches and tags. Use submit for a proposal subject to review.

## Reproduce and render

Run `npm ci` at the repository root. Then run `node check.mjs` in media/fleet with a supported Node version, Git, FFmpeg and ffprobe. This reads both reports and runs a temporary local sync and submit. It checks all proposal IDs and commit prefixes against proof.json, and verifies the film and captions. It does not rerun the historical load test. To refresh the selected fields deliberately, use `node replay.mjs --record`.

The production uses a 250-point animation, the [SiteKit Bloodshot routes from ContentGraph](https://github.com/kujolang/contentgraph/tree/main/media/contentgraph), Source artwork, Departure Mono and the Kujo mark. An original Sound instrumental accompanies 17 ElevenLabs Siren v4 takes.

Run `npm ci` in this directory and `bash render.sh preview` for stills. Restore the private takes directory to rebuild or explicitly authorize paid regeneration after copying script.json to voice.json with `node narrate.mjs --allow-tts`. Run `bash render.sh` then `node check.mjs`. Authenticated `bash share/deploy.sh` publishes a separate Worker.
