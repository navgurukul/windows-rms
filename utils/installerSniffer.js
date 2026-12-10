// Detects which installer technology a downloaded Windows installer uses by looking for the
// marker strings the installer stubs contain, so the right silent switch can be chosen
// (NSIS: /S, Inno Setup: /VERYSILENT, MSI: /qn) even when the server record does not say.
const fs = require('fs');

const SCAN_BYTES = 8 * 1024 * 1024; // the stubs sit near the start of the file

const MARKERS = [
    { type: 'nsis', needle: Buffer.from('Nullsoft Install System') },
    { type: 'inno', needle: Buffer.from('Inno Setup') },
];

function detectInstallerTypeFromBuffer(buf, fileName = '') {
    if (/\.msi$/i.test(fileName)) return 'msi';
    for (const { type, needle } of MARKERS) {
        if (buf.includes(needle)) return type;
    }
    return null;
}

// Returns 'nsis' | 'inno' | 'msi' | null (unknown). Never throws.
function detectInstallerType(filePath) {
    try {
        if (/\.msi$/i.test(filePath)) return 'msi';
        const fd = fs.openSync(filePath, 'r');
        try {
            const size = Math.min(fs.fstatSync(fd).size, SCAN_BYTES);
            const buf = Buffer.alloc(size);
            fs.readSync(fd, buf, 0, size, 0);
            return detectInstallerTypeFromBuffer(buf, filePath);
        } finally {
            fs.closeSync(fd);
        }
    } catch (err) {
        return null;
    }
}

module.exports = { detectInstallerType, detectInstallerTypeFromBuffer };
