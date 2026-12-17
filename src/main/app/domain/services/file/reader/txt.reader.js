import fs from "fs/promises"
import path from "node:path"
import { isNatusSignature } from "../../../utils/natus.validation.util.js";
import { checkFileImported } from "../../../utils/check-imported.util.js";
import { app } from "electron";
import { processAndPersistData } from "../../data/command/session.command.js";

import { parseNatusFile, isNativeAvailable } from "../../../../binding/index.js";
import Session from "../../../../persistence/dao/session.dao.js";


export async function processTxtFiles(window, filePaths) {
    if (!filePaths || filePaths.length === 0) {
        return {
            total: 0,
            imported: [],
            alreadyImported: [],
            errors: [],
            sessionIds: [],
        }
    }
    try {
        const fileReadPromises = filePaths.map(filePath => readFile(filePath))
        const results = await Promise.allSettled(fileReadPromises)
        const imported = []
        const alreadyImported = []
        const errors = []

        results.forEach((result, index) => {
            const fileName = path.basename(filePaths[index])
            if (result.status === 'fulfilled') {
                const resolved = result.value
                if (resolved.json !== null) {
                    const existingSessionId =
                        Session.findSessionIdByInputFileName(resolved.inputFileName) ??
                        Session.findSessionIdByContentHash(resolved.sessionCode)
                    if (existingSessionId != null) {
                        alreadyImported.push({
                            sessionId: Number(existingSessionId),
                            fileName: resolved.inputFileName,
                        })
                    } else {
                        try {
                            const createdSessionId = processAndPersistData(
                                resolved.inputFileName,
                                resolved.json,
                                resolved.sessionCode
                            )
                            if (createdSessionId != null) {
                                imported.push({
                                    sessionId: Number(createdSessionId),
                                    fileName: resolved.inputFileName,
                                })
                            } else {
                                errors.push({
                                    file: fileName,
                                    reason: 'Failed to save session to database',
                                })
                            }
                        } catch (persistErr) {
                            errors.push({
                                file: fileName,
                                reason: persistErr?.message || String(persistErr),
                            })
                            console.error(`Failed to persist file ${filePaths[index]}:`, persistErr)
                        }
                    }
                } else {
                    const existingId = resolved.sessionCode != null ? Number(resolved.sessionCode) : null
                    console.log(`File already imported, session ID: ${existingId}`)
                    alreadyImported.push({
                        sessionId: existingId,
                        fileName: resolved.inputFileName,
                    })
                }
            } else {
                errors.push({
                    file: fileName,
                    reason: result.reason?.message || String(result.reason),
                })
                console.error(`Failed to process file ${filePaths[index]}:`, result.reason)
            }
        })

        const sessionIds = [...new Set(
            [...imported, ...alreadyImported]
                .map(item => item.sessionId)
                .filter(id => id != null)
        )]

        const importResult = {
            importId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            total: filePaths.length,
            imported,
            alreadyImported,
            errors,
            sessionIds,
        }

        if (window && !window.isDestroyed()) {
            window.webContents.send("sessions:updated", {
                refresh: Date.now(),
                importResult,
            })
        }
        return importResult
    } catch (err) {
        console.error('Error processing files:', err)
        return {
            total: filePaths.length,
            imported: [],
            alreadyImported: [],
            errors: [{ file: 'Import', reason: err?.message || String(err) }],
            sessionIds: [],
        }
    }
}

async function readFile(inputPath) {
    if (!isTxt(inputPath)) {
        throw new Error("This file extension is not supported")
    }
    const inputFileName = path.basename(inputPath)

    if (isNativeAvailable) {
        try {
            const parsed = parseNatusFile(inputPath)
            if (!parsed.isNatus) {
                throw new Error("Not Natus data")
            }
            let existingSession = Session.findSessionIdByInputFileName(inputFileName)
            if (!existingSession) {
                existingSession = Session.findSessionIdByContentHash(parsed.contentHash)
            }
            if (existingSession) {
                return {
                    inputFileName: inputFileName,
                    json: null,
                    sessionCode: existingSession
                }
            }
            parsed._isNative = true
            return {
                inputFileName: inputFileName,
                json: parsed,
                sessionCode: parsed.contentHash
            }
        } catch (e) {
            if (e?.message?.startsWith('Sample count mismatch') || e?.message === 'Not Natus data') {
                throw e
            }
            console.warn('Native parser error, falling back to JS parser:', e)
        }
    }

    // Fallback to JS code
    let content = await fs.readFile(inputPath, {
        encoding: 'utf-16le',
        flag: 'r'
    })
    content = content.replace(/\r\n|\r|\n/g, '\n')
    if (!isNatusSignature(content)) {
        throw new Error("Not Natus data")
    }
    const result = checkFileImported(inputFileName, content)
    if (result.imported) {
        return {
            inputFileName: inputFileName,
            json: null,
            sessionCode: result.metadata
        }
    }
    const jsonParsed = parseText(content)
    return {
        inputFileName: inputFileName,
        json: jsonParsed,
        sessionCode: result.metadata
    }
}

function isTxt(filePath) {
    return path.extname(filePath).toLowerCase() === '.txt'
}

function parseValue(val) {
    if (/^-?\d+,\d+$/.test(val)) {
        return val.replace(',', '.');
    }
    return val;
}

function parseText(text) {
    text = text.replace(/\/\r?\n/g, ",");
    const lines = text.split(/\r?\n/);
    const result = {};
    let currentObj = null;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith(";")) continue;
        if (line.startsWith("...")) continue;
        const sectionMatch = line.match(/^\[([\d.]+)\s*-\s*([^\]]+)]/);
        if (sectionMatch) {
            const [, pathStr, name] = sectionMatch;
            const rest = line.slice(sectionMatch[0].length).trim();
            currentObj = setDeepByName(result, pathStr, name);
            if (rest) {
                const kvInline = rest.match(/^([^=]+)=(.*)$/);
                if (kvInline) {
                    const [, key, value] = kvInline;
                    currentObj[key.trim()] = parseValue(value.trim());
                }
            }
            continue;
        }
        const kvMatch = line.match(/^([^=]+)=(.*)$/);
        if (kvMatch) {
            const [, key, value] = kvMatch;
            if (currentObj) currentObj[key.trim()] = parseValue(value.trim());
            else result[key.trim()] = parseValue(value.trim());
        }
    }
    return result;
}


function setDeepByName(obj, pathStr, sectionName) {
    const parts = pathStr.split('.');
    let current = obj;
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (!current[p]) current[p] = {};
        current = current[p];
    }
    const lastPart = sectionName;
    if (!current[lastPart]) current[lastPart] = {};
    return current[lastPart];
}