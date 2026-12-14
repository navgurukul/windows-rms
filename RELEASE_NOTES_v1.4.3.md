# Release Notes - Sama System Admin v1.4.3

## Highlights
Patch and reliability release fixing the `silentArgs` crash on `rms-repository` installers, introducing universal silent installer configuration support, and improving elevated auto-update relaunches and daily telemetry sync. 
 
## What Changed

### Software Deployment & Universal Silent Installer 
- **Fixed `silentArgs` Regression:** Resolved the `silentArgs is not defined` error when executing non-portable installers from `rms-repository`.
- **Configurable Installer Execution:** Added support for `nsis`, `inno`, `msi`, `custom_exe`, and `portable` packages with server-driven `silent_args` (`raw_override`, switches, parameters), `run_as` (`system` or logged-in `user`), `elevation` (`highest` or `limited`), `success_exit_codes`, and pre/post/custom PowerShell hooks.
- **Deterministic Completion & Timeouts:** Replaced fixed 5-minute sleep timers with JSON status-file polling (`waitForTaskCompletion`), configurable `timeout_seconds` watchdogs, and immediate temp/scheduled-task cleanup.
- **Startup Ordering & Winget Health Check:** Deferred software installation until root certificate and Winget initialization finish, added bounded concurrency (up to 3 workers), and skipped forced `winget source reset` when the `winget` source is already healthy.

### Silent Auto-Updater & Process Lifecycle
- **Elevated Post-Update Relaunch:** Scheduled silent elevated relaunch (`--updated`) from the existing administrator token after NSIS updates finish, avoiding de-elevated `ShellExecAsUser` launches and cleanly handing over the single-instance lock.
- **Reduced Log Noise:** Throttled auto-updater download progress logging to 10% buckets.

### Telemetry & Logging Fixes
- **Accurate Active-Time Sync:** Updated single-day telemetry sync to report actual accumulated active minutes (capped per day) rather than a fixed 5-minute value, while distinguishing transient network failures from unregistered 404 responses.
- **Midnight Log Rollover:** Switched `logger.js` to resolve the daily `YYYY-MM-DD.log` path dynamically per write so multi-day background sessions rotate cleanly across date boundaries.
