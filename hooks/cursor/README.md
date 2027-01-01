# Factory hooks (cursor format)

`factory.yaml` declares this directory as a Factory-level hook source with `format: cursor` and `strict: true`. Factory-level hooks are appended to every worker, and a worker cannot remove them.

Open Factory Spec v0.2.0 defines how hook sources are declared, inherited, and enforced, but it does not define hook events, payloads, or commands. Those belong to the runtime profile. The `cursor` profile is the example the spec gives.

`hooks.json` uses the Cursor hooks file shape and runs `guard-factory-files.sh` before shell commands. The guard denies commands that merge, push to `main`, force-push, or change branch protection, and it asks for approval before a command changes factory configuration, CI workflows, or guardrail scripts. If nobody can answer, `onAsk: deny` denies the action.

Check the hook events and input format against your runtime's documentation before you rely on this. A runtime that does not support hooks or this format must reject the configuration for the run. The deterministic protection is forge branch protection plus `.github/workflows/factory-ci.yml` or `.gitlab-ci.yml`.
