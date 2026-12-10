require("../utils/logger");
const fs = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");
const { execSync } = require("child_process");
const schedule = require('node-cron');
const { BACKEND_BASE_URL } = require('../config/config');
const { getSerialNumber } = require('./metricService');
const { ensureCertificateInstalled } = require('./certificateService');
const { detectInstallerType } = require('../utils/installerSniffer');

// ==========================
// Controlled Software Store
// ==========================
const SYSTEM_DATA_FOLDER = 'C:\\System.ServiceData';
const INSTALLED_SOFTWARES_FILE = path.join(SYSTEM_DATA_FOLDER, 'installed_softwares.json');

function normalizeAppName(name) {
    if (!name) return '';
    return String(name).trim().toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-');
}

function getInstalledSoftwares() {
    try {
        if (fs.existsSync(INSTALLED_SOFTWARES_FILE)) {
            const content = fs.readFileSync(INSTALLED_SOFTWARES_FILE, 'utf8');
            return JSON.parse(content) || {};
        }
    } catch (err) {
        console.error('[SoftwareInstall] Error reading installed_softwares.json:', err.message);
    }
    return {};
}

function markSoftwareInstalled(softwareName, details = {}) {
    try {
        if (!fs.existsSync(SYSTEM_DATA_FOLDER)) {
            fs.mkdirSync(SYSTEM_DATA_FOLDER, { recursive: true });
        }
        const current = getInstalledSoftwares();
        const slug = normalizeAppName(softwareName);
        if (!slug) return;

        current[slug] = {
            installed: true,
            softwareName: softwareName,
            updatedAt: new Date().toISOString(),
            ...details
        };

        // Also normalize common aliases for AFE
        if (slug.includes('amazon') || slug.includes('afe')) {
            current['amazon-future-engineer'] = {
                installed: true,
                softwareName: 'Amazon Future Engineer',
                updatedAt: new Date().toISOString(),
                ...details
            };
            current['afe'] = {
                installed: true,
                softwareName: 'Amazon Future Engineer',
                updatedAt: new Date().toISOString(),
                ...details
            };
        }

        fs.writeFileSync(INSTALLED_SOFTWARES_FILE, JSON.stringify(current, null, 2), 'utf8');
        console.log(`[SoftwareInstall] Recorded ${softwareName} as installed in ${INSTALLED_SOFTWARES_FILE}`);
    } catch (err) {
        console.error('[SoftwareInstall] Error writing installed_softwares.json:', err.message);
    }
}

function isSoftwareMarkedInstalled(softwareName) {
    const current = getInstalledSoftwares();
    const slug = normalizeAppName(softwareName);
    if (current[slug] && current[slug].installed === true) {
        return true;
    }
    if (slug.includes('amazon') || slug.includes('afe')) {
        if (current['amazon-future-engineer']?.installed === true || current['afe']?.installed === true) {
            return true;
        }
    }
    return false;
}

// ==========================
// Install attempt limiter
// ==========================
// A failing installer used to be downloaded again (70-540 MB each time) at every app start.
// Allow at most MAX_INSTALL_ATTEMPTS_PER_DAY attempts per software in a rolling 24 hours.
// A successful install is caught earlier by the "already installed" checks, so it never hits this.
const INSTALL_ATTEMPTS_FILE = path.join(SYSTEM_DATA_FOLDER, 'install_attempts.json');
const MAX_INSTALL_ATTEMPTS_PER_DAY = 2;
const INSTALL_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;

function readInstallAttempts() {
    try {
        if (fs.existsSync(INSTALL_ATTEMPTS_FILE)) {
            return JSON.parse(fs.readFileSync(INSTALL_ATTEMPTS_FILE, 'utf8')) || {};
        }
    } catch (err) {
        console.error('[SoftwareInstall] Error reading install_attempts.json:', err.message);
    }
    return {};
}

function recentInstallAttempts(softwareName, now = Date.now()) {
    const list = readInstallAttempts()[normalizeAppName(softwareName)];
    return (Array.isArray(list) ? list : []).filter(ts => Number.isFinite(ts) && now - ts < INSTALL_ATTEMPT_WINDOW_MS);
}

function tooManyRecentInstallAttempts(softwareName) {
    return recentInstallAttempts(softwareName).length >= MAX_INSTALL_ATTEMPTS_PER_DAY;
}

function noteInstallAttempt(softwareName) {
    try {
        const slug = normalizeAppName(softwareName);
        if (!slug) return;
        if (!fs.existsSync(SYSTEM_DATA_FOLDER)) {
            fs.mkdirSync(SYSTEM_DATA_FOLDER, { recursive: true });
        }
        const all = readInstallAttempts();
        const now = Date.now();
        all[slug] = [...recentInstallAttempts(softwareName, now), now];
        fs.writeFileSync(INSTALL_ATTEMPTS_FILE, JSON.stringify(all, null, 2), 'utf8');
    } catch (err) {
        console.error('[SoftwareInstall] Error writing install_attempts.json:', err.message);
    }
}

function checkPhysicalInstallationFallback(softwareName) {
    try {
        const slug = normalizeAppName(softwareName);
        // Specifically check for Amazon Future Engineer
        if (slug.includes('amazon') || slug.includes('afe')) {
            const afePaths = [
                'C:\\Program Files\\Amazon Future Engineer\\Amazon Future Engineer.exe',
                path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Amazon Future Engineer', 'Amazon Future Engineer.exe'),
                path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop', 'Amazon Future Engineer.lnk')
            ];
            for (const p of afePaths) {
                if (fs.existsSync(p)) {
                    console.log(`[SoftwareInstall] Physically detected ${softwareName} at ${p}. Seeding into controlled store.`);
                    markSoftwareInstalled(softwareName, { source: 'physical-detection', detectedPath: p });
                    return true;
                }
            }
        }

        // Specifically check for AI Tutor
        if (slug.includes('aitutor') || slug.includes('ai-tutor')) {
            const aiTutorPaths = [
                'C:\\Program Files\\AITutor-Test\\python\\python.exe',
                'C:\\Program Files\\AITutor\\python\\python.exe',
                path.join(process.env.LOCALAPPDATA || '', 'Programs', 'AITutor-Test', 'python', 'python.exe'),
                path.join(process.env.LOCALAPPDATA || '', 'Programs', 'AITutor', 'python', 'python.exe'),
                path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop', 'AI Tutor (test build).lnk'),
                path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop', 'AI Tutor.lnk'),
                path.join(os.homedir(), 'Desktop', 'AI Tutor (test build).lnk'),
                path.join(os.homedir(), 'OneDrive', 'Desktop', 'AI Tutor (test build).lnk')
            ];
            for (const p of aiTutorPaths) {
                if (fs.existsSync(p)) {
                    console.log(`[SoftwareInstall] Physically detected ${softwareName} at ${p}. Seeding into controlled store.`);
                    markSoftwareInstalled(softwareName, { source: 'physical-detection', detectedPath: p });
                    return true;
                }
            }
            return false;
        }

        // Generic check for standard apps
        const genericPaths = [
            `C:\\Program Files\\${softwareName}`,
            `C:\\Program Files\\${softwareName.replace(/\\s+/g, '')}`,
            path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop', `${softwareName}.lnk`)
        ];
        for (const gp of genericPaths) {
            if (fs.existsSync(gp)) {
                console.log(`[SoftwareInstall] Physically detected ${softwareName} at ${gp}. Seeding into controlled store.`);
                markSoftwareInstalled(softwareName, { source: 'physical-detection', detectedPath: gp });
                return true;
            }
        }
    } catch (err) {
        console.warn('[SoftwareInstall] Physical detection check error:', err.message);
    }
    return false;
}

function cleanOrphanedTempInstallers() {
    try {
        const tempDir = os.tmpdir();
        const files = fs.readdirSync(tempDir);
        for (const f of files) {
            if (
                f.includes('-rms-install.') ||
                (f.startsWith('AFE-') && f.endsWith('.exe')) ||
                (f.toLowerCase().includes('sama') && f.endsWith('.exe') && f.includes('setup')) ||
                (f.toLowerCase().includes('aitutor') && f.endsWith('.exe'))
            ) {
                try {
                    const filePath = path.join(tempDir, f);
                    const stat = fs.statSync(filePath);
                    // If file is older than 30 minutes, clean it up
                    if (Date.now() - stat.mtimeMs > 1800000) {
                        fs.unlinkSync(filePath);
                        console.log(`[SoftwareInstall] Cleaned orphaned installer: ${f}`);
                    }
                } catch (e) {}
            }
        }
    } catch (err) {
        console.warn('[SoftwareInstall] Temp cleanup warning:', err.message);
    }
}

async function isSoftwareInstalled(wingetId, softwareName) {
    try {
        const output = execSync(`winget list --id "${wingetId}"`, { encoding: "utf-8" });
        if (output.includes(`${wingetId}`) || output.toLowerCase().includes(softwareName.toLowerCase())) {
            return true;
        }
        if (output.includes("No installed package found matching input criteria.")) {
            return false;
        }
        return true;
    } catch (err) {
        return false;
    }
}

// ==========================
// Robust Argument & Execution Helpers
// ==========================

function resolveInstallArguments(installerType, silentArgs, setupLogPath) {
    const type = (installerType || 'custom_exe').toLowerCase();

    // 1. If silentArgs is a string that might be JSON
    if (typeof silentArgs === 'string' && silentArgs.trim().length > 0) {
        try {
            const parsed = JSON.parse(silentArgs);
            if (parsed && typeof parsed === 'object') {
                silentArgs = parsed;
            } else {
                return silentArgs.trim();
            }
        } catch {
            return silentArgs.trim();
        }
    }

    // 2. If silentArgs is a structured object
    if (silentArgs && typeof silentArgs === 'object' && !Array.isArray(silentArgs)) {
        if (silentArgs.raw_override) {
            return String(silentArgs.raw_override);
        }
        let parts = [];
        if (Array.isArray(silentArgs.switches)) {
            parts.push(...silentArgs.switches);
        }
        if (silentArgs.parameters && typeof silentArgs.parameters === 'object') {
            for (const [k, v] of Object.entries(silentArgs.parameters)) {
                if (type === 'msi') {
                    parts.push(`${k}="${v}"`);
                } else {
                    parts.push(`/${k}="${v}"`);
                }
            }
        }
        if (parts.length > 0) {
            return parts.join(' ');
        }
    }

    // 3. Fallback defaults by installer type
    switch (type) {
        case 'inno':
            return `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-${setupLogPath ? ` /LOG="${setupLogPath}"` : ''}`;
        case 'nsis':
            return '/S';
        case 'msi':
            return '/qn /norestart ALLUSERS=1';
        case 'winget':
            return '--silent --accept-source-agreements --accept-package-agreements --force --disable-interactivity --scope machine';
        default:
            return '';
    }
}

async function waitForTaskCompletion(statusPath, taskName, timeoutSeconds = 600, logPath = null) {
    const startTime = Date.now();
    const maxWaitMs = Math.max(30, timeoutSeconds) * 1000;
    const pollIntervalMs = 2000;

    while (Date.now() - startTime < maxWaitMs) {
        if (fs.existsSync(statusPath)) {
            try {
                const raw = fs.readFileSync(statusPath, 'utf8');
                const parsed = JSON.parse(raw);
                if (parsed && parsed.completed === true) {
                    return parsed;
                }
            } catch {
                // file may be momentarily locked during write
            }
        }
        await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }

    console.warn(`[SoftwareInstall] Task ${taskName} timed out after ${timeoutSeconds}s. Terminating scheduled task.`);
    try {
        execSync(`schtasks /End /TN "${taskName}"`, { stdio: "ignore" });
    } catch {}

    let logPreview = '';
    if (logPath && fs.existsSync(logPath)) {
        try {
            logPreview = fs.readFileSync(logPath, 'utf8').slice(-1000);
        } catch {}
    }

    return {
        completed: false,
        isSuccessful: false,
        exitCode: -1,
        timedOut: true,
        logPreview
    };
}

// ==========================
// installViaWingetTask()
// ==========================
async function installViaWingetTask(software_name, softwareId, length = 1, source = "winget", shouldUpdateSource = false, softwareData = {}) {
    const tempDir = os.tmpdir();
    const safeId = String(softwareId).replace(/[^a-zA-Z0-9._-]/g, "_");
    const effectiveSource = source ? source : "winget";
    const scriptPath = path.join(tempDir, `${safeId}-winget-install.ps1`);
    const logPath = path.join(tempDir, `${safeId}-winget-install.log`);
    const statusPath = path.join(tempDir, `${safeId}-winget-status.json`);
    const taskName = `WingetInstall_${safeId}_${Date.now()}`;
    const startTime = getFutureTime(2);
    const timeoutSeconds = softwareData.timeout_seconds ? Number(softwareData.timeout_seconds) : 600;

    const sourceUpdateBlock = shouldUpdateSource
        ? `
            Write-Host "Updating Winget sources before installation..."
            try {
                winget source update --disable-interactivity
            } catch {
                Write-Host "Winget source update notice: $($_.Exception.Message)"
            }`
        : "";

    const psContent = `
        Start-Transcript -Path "${logPath}" -Append
        $exitCode = 1
        try {${sourceUpdateBlock}
            winget install --id ${softwareId} --source ${effectiveSource} --silent --accept-source-agreements --accept-package-agreements --force --disable-interactivity --scope machine
            $exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }
        } catch {
            Write-Host "Error installing ${softwareId}: $($_.Exception.Message)"
            $exitCode = 9999
        }
        Write-Host "WingetExitCode=$exitCode"
        Stop-Transcript

        $isSuccess = ($exitCode -eq 0 -or $exitCode -eq 3010)
        try {
            @{
                completed = $true
                isSuccessful = $isSuccess
                exitCode = $exitCode
            } | ConvertTo-Json | Set-Content -Path "${statusPath.replace(/\\/g, "\\\\")}" -Force
        } catch {}
    `;
    fs.writeFileSync(scriptPath, psContent);

    console.log(`[SoftwareInstall] PowerShell script: ${scriptPath}`);
    console.log(`[SoftwareInstall] Log file will be: ${logPath}`);
    console.log(`[SoftwareInstall] Task name: ${taskName} scheduled for: ${startTime}`);

    const escapedScriptPath = scriptPath.replace(/\\/g, "\\\\");
    try {
        const taskCmd = `schtasks /Create /TN "${taskName}" /TR "powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass -File \\"${escapedScriptPath}\\"" /SC ONCE /ST ${startTime} /RL HIGHEST /RU "%USERNAME%" /F`;
        execSync(taskCmd);
        try { execSync(`schtasks /Run /TN "${taskName}"`); } catch {}
        console.log(`[SoftwareInstall] ${softwareId} installation task scheduled and triggered silently via Winget.`);

        // Await completion via status file or timeout
        const result = await waitForTaskCompletion(statusPath, taskName, timeoutSeconds, logPath);
        const isSuccessful = result.isSuccessful === true;

        console.log(`[SoftwareInstall] Winget result for ${softwareId}: isSuccessful=${isSuccessful} exitCode=${result.exitCode}`);

        try {
            await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                serial_number: await getSerialNumber(),
                software_name: software_name,
                isSuccessful
            });
            console.log(`[SoftwareInstall] History created for ${softwareId}: ${isSuccessful}`);
        } catch (err) {
            console.error("[SoftwareInstall] Error creating history:", err.message);
        }

        try { execSync(`schtasks /Delete /TN "${taskName}" /F`, { stdio: "ignore" }); } catch {}
        try { fs.unlinkSync(scriptPath); } catch {}
        try { fs.unlinkSync(statusPath); } catch {}
        try { fs.unlinkSync(logPath); } catch {}

    } catch (error) {
        console.error(`[SoftwareInstall] Scheduled task failed: ${error.message}`);
        try {
            await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                serial_number: await getSerialNumber(),
                software_name,
                isSuccessful: false
            });
        } catch (err) {
            console.error("[SoftwareInstall] Error creating history for failed task:", err.message);
        }
    }
}

// ==========================
// installScriptFileViaTask()
// ==========================
async function installScriptFileViaTask(software_name, scriptInfo, length = 1, softwareData = {}) {
    const { url, ext } = scriptInfo;
    const tempDir = os.tmpdir();
    const safeName = String(software_name).replace(/[^a-zA-Z0-9._-]/g, "_");
    const downloadPath = path.join(tempDir, `${safeName}-script${ext}`);
    const scriptPath = path.join(tempDir, `${safeName}-script-install.ps1`);
    const logPath = path.join(tempDir, `${safeName}-script-install.log`);
    const statusPath = path.join(tempDir, `${safeName}-script-status.json`);
    const taskName = `ScriptInstall_${safeName}_${Date.now()}`;
    const startTime = getFutureTime(2);
    const timeoutSeconds = softwareData.timeout_seconds ? Number(softwareData.timeout_seconds) : 600;

    let runLine;
    switch (ext.toLowerCase()) {
        case ".ps1":
            runLine = `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $localPath`;
            break;
        case ".sh":
            runLine = `& bash $localPath`;
            break;
        case ".cmd":
        case ".bat":
        default:
            runLine = `& cmd.exe /c $localPath`;
            break;
    }

    const psContent = `
        Start-Transcript -Path "${logPath}" -Append
        $exitCode = 1
        try {
            $scriptUrl = "${url}"
            $localPath = "${downloadPath.replace(/\\/g, "\\\\")}"
            $ProgressPreference = 'SilentlyContinue'
            Write-Host "Downloading script from $scriptUrl"
            Invoke-WebRequest -Uri $scriptUrl -OutFile $localPath -UseBasicParsing
            Write-Host "Running script $localPath"
            ${runLine}
            $exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }
            if ($exitCode -eq 0) {
                Write-Host "SCRIPT_INSTALL_SUCCESS"
            } else {
                Write-Host "SCRIPT_INSTALL_FAILED exit $exitCode"
            }
        } catch {
            Write-Host "Error running script for ${safeName}: $($_.Exception.Message)"
            $exitCode = 9999
        } finally {
            try { Remove-Item -Path $localPath -Force -ErrorAction SilentlyContinue } catch {}
            Stop-Transcript
            $isSuccess = ($exitCode -eq 0)
            try {
                @{
                    completed = $true
                    isSuccessful = $isSuccess
                    exitCode = $exitCode
                } | ConvertTo-Json | Set-Content -Path "${statusPath.replace(/\\/g, "\\\\")}" -Force
            } catch {}
        }
    `;
    fs.writeFileSync(scriptPath, psContent);

    console.log(`[SoftwareInstall] PowerShell script: ${scriptPath}`);
    console.log(`[SoftwareInstall] Log file will be: ${logPath}`);
    console.log(`[SoftwareInstall] Task name: ${taskName} scheduled for: ${startTime}`);

    const escapedScriptPath = scriptPath.replace(/\\/g, "\\\\");
    try {
        const taskCmd = `schtasks /Create /TN "${taskName}" /TR "powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass -File \\"${escapedScriptPath}\\"" /SC ONCE /ST ${startTime} /RL HIGHEST /RU "%USERNAME%" /F`;
        execSync(taskCmd);
        try { execSync(`schtasks /Run /TN "${taskName}"`); } catch {}
        console.log(`[SoftwareInstall] ${safeName} script install scheduled silently.`);

        const result = await waitForTaskCompletion(statusPath, taskName, timeoutSeconds, logPath);
        const isSuccessful = result.isSuccessful === true;

        try {
            await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                serial_number: await getSerialNumber(),
                software_name: software_name,
                isSuccessful
            });
            console.log(`[SoftwareInstall] History created for ${safeName}: ${isSuccessful}`);
        } catch (err) {
            console.error("[SoftwareInstall] Error creating history:", err.message);
        }

        try { execSync(`schtasks /Delete /TN "${taskName}" /F`, { stdio: "ignore" }); } catch {}
        try { fs.unlinkSync(scriptPath); } catch {}
        try { fs.unlinkSync(statusPath); } catch {}
        try { fs.unlinkSync(logPath); } catch {}
        try { fs.unlinkSync(downloadPath); } catch {}

    } catch (error) {
        console.error(`[SoftwareInstall] Scheduled task failed: ${error.message}`);
        try {
            await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                serial_number: await getSerialNumber(),
                software_name: software_name,
                isSuccessful: false
            });
        } catch (err) {
            console.error("[SoftwareInstall] Error creating history for failed task:", err.message);
        }
    }
}

// ==========================
// supporting helpers
// ==========================

function getScriptInfo(software) {
    const url =
        software.file_url ||
        software.script_url ||
        software.url ||
        (typeof software.winget_id === "string" && /^https?:\/\//i.test(software.winget_id) ? software.winget_id : "") ||
        "";

    if (!url) return null;

    const match = url.match(/\.(bat|cmd|sh|ps1)(?:\?.*)?$/i);
    if (!match) return null;

    return { url, ext: `.${match[1].toLowerCase()}` };
}

function getFutureTime(minutesAhead = 3) {
    const now = new Date();
    now.setMinutes(now.getMinutes() + minutesAhead);
    const hours = now.getHours().toString().padStart(2, "0");
    const minutes = now.getMinutes().toString().padStart(2, "0");
    return `${hours}:${minutes}`;
}

// Scheduled job (if needed)
schedule.schedule("0 5 * * *", async () => {
    console.log("[SoftwareInstall] Running scheduled install worker...");
    try {
        const resp = await axios.get(`${BACKEND_BASE_URL}/api/softwares/notInstalled?serial_number=${await getSerialNumber()}`);
        const items = resp.data || [];
        if (Array.isArray(items)) {
            let hasUpdatedSource = false;
            for (const item of items) {
                if (typeof item === 'string') {
                    await installViaWingetTask(item, item, items.length);
                } else if (item && item.winget_id) {
                    if (item.source === 'rms-repository') {
                        await installFromRmsRepository(item.software_name, item.winget_id, items.length, item.isPortable, null, item);
                    } else {
                        const shouldUpdate = !hasUpdatedSource;
                        if (shouldUpdate) hasUpdatedSource = true;
                        await installViaWingetTask(item.software_name, item.winget_id, items.length, item.source, shouldUpdate, item);
                    }
                }
            }
        }
    } catch (err) {
        console.error("[SoftwareInstall] Error fetching or installing:", err.message);
    }
}, {
    scheduled: false,
    timezone: "Asia/Kolkata"
});

async function attemptWingetHardFix() {
    console.log("[SoftwareInstall] Attempting Winget hard fix...");

    try {
        execSync(`powershell.exe -Command "winget source reset --force"`, { stdio: "ignore" });
        console.log("[SoftwareInstall] Winget source reset completed.");
    } catch {
        console.log("[SoftwareInstall] Winget reset failed or not needed. Continuing normally...");
    }

    try {
        execSync(`powershell.exe -Command "winget source add msstore"`, { stdio: "ignore" });
        console.log("[SoftwareInstall] Ensured msstore source exists.");
    } catch {
        console.log("[SoftwareInstall] Could not add msstore source. Continuing...");
    }

    console.log("[SoftwareInstall] Startup continues normally.");
}

// ==========================
// installFromRmsRepository()
// ==========================
async function installFromRmsRepository(software_name, filename, length = 1, isPortable = false, customArgs = null, softwareData = {}) {
    await ensureCertificateInstalled();

    const tempDir = os.tmpdir();
    const installerPath = path.join(tempDir, filename);
    const safeName = software_name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const scriptPath = path.join(tempDir, `${safeName}-rms-install.ps1`);
    const logPath = path.join(tempDir, `${safeName}-rms-install.log`);
    const statusPath = path.join(tempDir, `${safeName}-rms-status.json`);
    const taskName = `RMSInstall_${safeName}_${Date.now()}`;

    // Extract configurations with backward-compatible defaults
    let installerType = (softwareData.installer_type || (
        ((software_name && (software_name.toLowerCase().includes('inno') || software_name.toLowerCase().includes('aitutor'))) ||
         (filename && (filename.toLowerCase().includes('inno') || filename.toLowerCase().includes('aitutor'))))
            ? 'inno'
            : (filename.toLowerCase().endsWith('.msi') ? 'msi' : 'custom_exe')
    )).toLowerCase();

    const silentArgs = customArgs || softwareData.silent_args || null;
    const timeoutSeconds = softwareData.timeout_seconds ? Number(softwareData.timeout_seconds) : 600;
    const runAs = (softwareData.run_as || 'system').toLowerCase();
    const elevation = (softwareData.elevation || 'highest').toUpperCase();
    const processNameToWait = softwareData.process_name_to_wait || '';
    const successExitCodes = softwareData.success_exit_codes || '0,3010';
    const preInstallScript = softwareData.pre_install_script || '';
    const postInstallScript = softwareData.post_install_script || '';
    const customInstallScript = softwareData.custom_install_script || '';

    try {
        console.log(`[SoftwareInstall] Downloading ${software_name} (${filename}) from RMS repository...`);
        const response = await axios({
            method: 'get',
            // The serial lets the server count downloads per device (its per-device daily cap needs it)
            url: `${BACKEND_BASE_URL}/softwares/${encodeURIComponent(filename)}?serial_number=${encodeURIComponent(await getSerialNumber())}`,
            responseType: 'stream'
        });

        const writer = fs.createWriteStream(installerPath);
        response.data.pipe(writer);

        await new Promise((resolve, reject) => {
            writer.on('finish', resolve);
            writer.on('error', reject);
        });

        console.log(`[SoftwareInstall] [SUCCESS] Downloaded ${filename} to ${installerPath}`);

        // The server record may say 'winget' (old column default) or 'custom_exe', neither of which
        // carries a silent switch for NSIS/Inno installers, so the installer waits for a click until the
        // watchdog kills it. Unless the admin set explicit arguments, look inside the file instead.
        const hasExplicitArgs = Boolean(customArgs) ||
            (typeof silentArgs === 'string' && silentArgs.trim().length > 0) ||
            (silentArgs && typeof silentArgs === 'object' && Object.keys(silentArgs).length > 0);
        if (!isPortable && !hasExplicitArgs && (installerType === 'winget' || installerType === 'custom_exe')) {
            const sniffed = detectInstallerType(installerPath);
            if (sniffed) {
                console.log(`[SoftwareInstall] Detected ${sniffed} installer for ${software_name} (server said "${installerType}").`);
                installerType = sniffed;
            }
        }

        // Handle Portable software
        if (isPortable) {
            const destFolder = `C:\\Program Files\\${software_name.replace(/\\s+/g, '')}`;
            const psContent = `
                Start-Transcript -Path "${logPath}" -Append
                try {
                    if (!(Test-Path -Path "${destFolder}")) {
                        New-Item -ItemType Directory -Force -Path "${destFolder}"
                    }
                    $destPath = "${destFolder}\\${filename}"
                    Move-Item -Path "${installerPath}" -Destination $destPath -Force
                    
                    $WshShell = New-Object -comObject WScript.Shell
                    $Shortcut = $WshShell.CreateShortcut("$env:Public\\Desktop\\${software_name}.lnk")
                    $Shortcut.TargetPath = $destPath
                    $Shortcut.Save()
                    
                    Write-Host "Portable setup completed for ${software_name}"
                    Write-Host "InstallExitCode=0"
                    $isSuccess = $true
                    $exitCode = 0
                } catch {
                    Write-Host "Error setting up ${software_name}: $($_.Exception.Message)"
                    $isSuccess = $false
                    $exitCode = 1
                }
                Stop-Transcript
                try {
                    @{
                        completed = $true
                        isSuccessful = $isSuccess
                        exitCode = $exitCode
                    } | ConvertTo-Json | Set-Content -Path "${statusPath.replace(/\\/g, "\\\\")}" -Force
                } catch {}
            `;
            fs.writeFileSync(scriptPath, psContent);
        } else {
            // Installer execution
            const setupLogPath = path.join(tempDir, `${safeName}_setup_detail.log`);
            const argString = resolveInstallArguments(installerType, silentArgs, setupLogPath);

            const preInstallBlock = preInstallScript ? `
                try {
                    Write-Host "Running pre-install script..."
                    ${preInstallScript}
                } catch {
                    Write-Host "Pre-install script notice: $($_.Exception.Message)"
                }
            ` : '';

            const postInstallBlock = postInstallScript ? `
                try {
                    Write-Host "Running post-install script..."
                    ${postInstallScript}
                } catch {
                    Write-Host "Post-install script notice: $($_.Exception.Message)"
                }
            ` : '';

            const waitProcessBlock = processNameToWait ? `
                Write-Host "Waiting for detached process: ${processNameToWait}"
                Get-Process -Name "${processNameToWait}" -ErrorAction SilentlyContinue | Wait-Process -Timeout 300 -ErrorAction SilentlyContinue
            ` : '';

            let execBlock = '';
            if (customInstallScript) {
                execBlock = `
                    Write-Host "Executing custom install script"
                    ${customInstallScript}
                    $exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }
                `;
            } else if (installerType === 'msi') {
                execBlock = `
                    Write-Host "Executing MSI installer: msiexec.exe /i \`"${installerPath}\`" ${argString}"
                    $proc = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i \`"${installerPath}\`" ${argString}" -Wait -PassThru
                    $exitCode = $proc.ExitCode
                `;
            } else {
                execBlock = `
                    Write-Host "Executing installer: \`"${installerPath}\`" ${argString}"
                    $proc = Start-Process -FilePath "${installerPath}" -ArgumentList "${argString}" -Wait -PassThru
                    $exitCode = $proc.ExitCode
                `;
            }

            const psContent = `
                Start-Transcript -Path "${logPath}" -Append
                $exitCode = 1
                $isSuccess = $false

                try {
                    Write-Host "=== RMS Installer Runner: ${software_name} (${installerType}) ==="

                    if (Test-Path "${installerPath}") {
                        Unblock-File -Path "${installerPath}" -ErrorAction SilentlyContinue
                    }

                    ${preInstallBlock}

                    ${execBlock}

                    ${waitProcessBlock}

                    Write-Host "Execution finished with exit code: $exitCode"

                    $allowedCodes = "${successExitCodes}".Split(',') | ForEach-Object { [int]$_.Trim() }
                    if ($allowedCodes -contains $exitCode) {
                        $isSuccess = $true
                    }

                    if ($isSuccess) {
                        ${postInstallBlock}
                    }
                } catch {
                    Write-Host "Installer error: $($_.Exception.Message)"
                    $exitCode = 9999
                    $isSuccess = $false
                } finally {
                    Write-Host "Installation completed with ExitCode=$exitCode Success=$isSuccess"
                    Stop-Transcript

                    try {
                        if (Test-Path "${installerPath}") {
                            Remove-Item -Path "${installerPath}" -Force -ErrorAction SilentlyContinue
                            Write-Host "Cleaned up installer payload."
                        }
                    } catch {}

                    try {
                        @{
                            completed = $true
                            isSuccessful = $isSuccess
                            exitCode = $exitCode
                        } | ConvertTo-Json | Set-Content -Path "${statusPath.replace(/\\/g, "\\\\")}" -Force
                    } catch {}
                }
            `;
            fs.writeFileSync(scriptPath, psContent);
        }

        const escapedScriptPath = scriptPath.replace(/\\/g, "\\\\");
        const startTime = getFutureTime(2);
        const taskUser = (runAs === 'user' || runAs === 'logged_in_user') ? '"%USERNAME%"' : 'SYSTEM';
        const taskElevation = elevation === 'LIMITED' ? 'LIMITED' : 'HIGHEST';

        const taskCmd = `schtasks /Create /TN "${taskName}" /TR "powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass -File \\"${escapedScriptPath}\\"" /SC ONCE /ST ${startTime} /RL ${taskElevation} /RU ${taskUser} /F`;
        execSync(taskCmd);

        try {
            execSync(`schtasks /Run /TN "${taskName}"`);
        } catch (runErr) {
            console.log(`[SoftwareInstall] Task scheduled for ${startTime}, trigger notice: ${runErr.message}`);
        }

        console.log(`[SoftwareInstall] [SUCCESS] ${software_name} installation task scheduled and triggered silently.`);

        // Await completion or watchdog timeout
        const result = await waitForTaskCompletion(statusPath, taskName, timeoutSeconds, logPath);
        const isSuccessful = result.isSuccessful === true;

        if (isSuccessful) {
            console.log(`[SoftwareInstall] [SUCCESS] ${software_name} installed successfully.`);
            markSoftwareInstalled(software_name, { filename, isPortable, installedAt: new Date().toISOString() });
        } else {
            console.log(`[SoftwareInstall] [WARN] Installation for ${software_name} finished with failure or timeout.`);
        }

        try {
            await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                serial_number: await getSerialNumber(),
                software_name: software_name,
                isSuccessful
            });
            console.log(`[SoftwareInstall] History created for ${software_name}: ${isSuccessful}`);
        } catch (err) {
            console.error("[SoftwareInstall] [ERROR] Error creating history:", err.message);
        }

        // Immediate cleanup
        try { execSync(`schtasks /Delete /TN "${taskName}" /F`, { stdio: "ignore" }); } catch {}
        try { if (fs.existsSync(installerPath)) fs.unlinkSync(installerPath); } catch {}
        try { if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath); } catch {}
        try { if (fs.existsSync(statusPath)) fs.unlinkSync(statusPath); } catch {}
        try { if (fs.existsSync(logPath)) fs.unlinkSync(logPath); } catch {}
        cleanOrphanedTempInstallers();

    } catch (error) {
        console.error(`[SoftwareInstall] [ERROR] RMS Repository installation failed: ${error.message}`);
        try {
            await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                serial_number: await getSerialNumber(),
                software_name: software_name,
                isSuccessful: false
            });
        } catch {}
    }
}

// ==========================
// Sequential Software Installation Loop
// ==========================
const demoFunction = async () => {
    try {
        setTimeout(async () => {
            const serialNumber = await getSerialNumber();
            const response = await axios.get(
                `${BACKEND_BASE_URL}/api/softwares/notInstalled?serial_number=${serialNumber}`
            );

            const notInstalled = response.data;
            console.log("[SoftwareInstall] fetchNotInstalledSoftwares:", notInstalled);

            if (!Array.isArray(notInstalled) || notInstalled.length === 0) {
                console.log("[SoftwareInstall] All softwares are already installed or no active softwares found.");
                return;
            }

            let hasUpdatedWingetSources = false;

            for (const software of notInstalled) {
                const { software_name, winget_id, source, isPortable } = software;

                // 1. Check if item is a script file (bash/bat/ps1)
                const scriptInfo = getScriptInfo(software);
                if (scriptInfo) {
                    if (tooManyRecentInstallAttempts(software_name)) {
                        console.log(`[SoftwareInstall] ${software_name}: already tried ${MAX_INSTALL_ATTEMPTS_PER_DAY} times in the last 24h, not downloading the script again today.`);
                        continue;
                    }
                    noteInstallAttempt(software_name);
                    console.log(`[SoftwareInstall] Installing script: ${software_name} (${scriptInfo.url})`);
                    await installScriptFileViaTask(software_name, scriptInfo, notInstalled.length, software);
                    continue;
                }

                // 2. Check if already installed
                let alreadyInstalled = false;

                if (source === 'rms-repository') {
                    if (isSoftwareMarkedInstalled(software_name)) {
                        alreadyInstalled = true;
                    } else if (checkPhysicalInstallationFallback(software_name)) {
                        alreadyInstalled = true;
                    }
                } else {
                    if (await isSoftwareInstalled(winget_id, software_name)) {
                        alreadyInstalled = true;
                    }
                }

                if (alreadyInstalled) {
                    console.log(`[SoftwareInstall] ${software_name} is already installed. Skipping download.`);
                    try {
                        await axios.post(`${BACKEND_BASE_URL}/api/softwares/addHistory`, {
                            serial_number: await getSerialNumber(),
                            software_name: software_name,
                            isSuccessful: true
                        });
                        console.log(`[SoftwareInstall] History created for ${software_name}: true`);
                    } catch {}
                    continue;
                }

                if (source === 'rms-repository') {
                    // Stop re-downloading a large installer that keeps failing (max 2 tries per software per 24h)
                    if (tooManyRecentInstallAttempts(software_name)) {
                        console.log(`[SoftwareInstall] ${software_name}: already tried ${MAX_INSTALL_ATTEMPTS_PER_DAY} times in the last 24h, not downloading again today.`);
                        continue;
                    }
                    noteInstallAttempt(software_name);
                }

                console.log(`[SoftwareInstall] Installing: ${software_name} (${winget_id}) via ${source || 'winget'}`);

                if (source === 'rms-repository') {
                    cleanOrphanedTempInstallers();
                    await installFromRmsRepository(software_name, winget_id, notInstalled.length, isPortable, null, software);
                } else {
                    const shouldUpdate = !hasUpdatedWingetSources;
                    if (shouldUpdate) {
                        hasUpdatedWingetSources = true;
                    }
                    await installViaWingetTask(software_name, winget_id, notInstalled.length, source, shouldUpdate, software);
                }
            }
        }, 5000);
    } catch (error) {
        console.error('[SoftwareInstall] Error fetching or installing software in demoFunction:', error.message);
    }
}
demoFunction();

module.exports = {
    installViaWingetTask,
    attemptWingetHardFix,
    installFromRmsRepository,
    normalizeAppName,
    getInstalledSoftwares,
    markSoftwareInstalled,
    isSoftwareMarkedInstalled,
    checkPhysicalInstallationFallback,
    cleanOrphanedTempInstallers,
    tooManyRecentInstallAttempts,
    noteInstallAttempt,
    INSTALLED_SOFTWARES_FILE,
    SYSTEM_DATA_FOLDER,
    installScriptFileViaTask,
    getScriptInfo,
    resolveInstallArguments,
    waitForTaskCompletion
};
