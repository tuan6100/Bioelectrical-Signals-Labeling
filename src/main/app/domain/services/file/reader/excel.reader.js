import ExcelJS from "exceljs";
import { persistExcelData } from "../../data/command/session.command.js";
import { encodeSamplesToFloat32Blob } from "../../../utils/samples-blob.util.js";
import Session from "../../../../persistence/dao/session.dao.js";
import path from "node:path";

export async function readExcelSession(filePath) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);

    const sessionSheet = workbook.getWorksheet('Session Info');
    if (!sessionSheet) {
        throw new Error("Invalid Excel file: Missing 'Session Info' sheet");
    }

    let sessionData = {};
    const headerRow = sessionSheet.getRow(1);
    const dataRow = sessionSheet.getRow(2);
    headerRow.eachCell((cell, colNumber) => {
        const header = cell.value;
        if (header) {
            sessionData[header] = dataRow.getCell(colNumber).value;
        }
    });
    const toCamelCase = (str) => str.replace(/_([a-z])/g, (g) => g[1].toUpperCase());
    sessionData = Object.fromEntries(
        Object.entries(sessionData).map(([key, value]) => [toCamelCase(key), value])
    );

    const annotations = [];
    const channels = [];
    for (const sheet of workbook.worksheets) {
        if (sheet.name.startsWith('Labels_')) {
            const channelNumber = parseInt(sheet.name.split('_')[1]);
            const headers = {};
            sheet.getRow(1).eachCell((cell, colNumber) => {
                headers[cell.value] = colNumber;
            });
            sheet.eachRow((row, rowNumber) => {
                if (rowNumber > 1) {
                    let labelName = row.getCell(headers['label_name']).value;
                    if (labelName && typeof labelName === 'object' && labelName.text) {
                        labelName = labelName.text;
                    }
                    annotations.push({
                        channelNumber: channelNumber,
                        labelName: labelName,
                        startTime: row.getCell(headers['start_time']).value,
                        endTime: row.getCell(headers['end_time']).value,
                        note: row.getCell(headers['note'])?.value || '',
                        needsRevision: row.getCell(headers['needs_revision']).value === 'Yes'
                    });
                }
            });
        }
        if (sheet.name.startsWith('Channel_')) {
            const channelNumber = parseInt(sheet.name.split('_')[1]);
            const headers = {};
            sheet.getRow(1).eachCell((cell, colNumber) => {
                headers[cell.value] = colNumber;
            });
            const samples = [];
            let metadata = {};
            sheet.eachRow((row, rowNumber) => {
                if (rowNumber === 2) {
                    metadata = {
                        channelId: row.getCell(headers['channel_id']).value,
                        channelNumber: row.getCell(headers['channel_number']).value,
                        samplingFrequencyKhz: row.getCell(headers['sampling_frequency']).value,
                        subsampledKhz: row.getCell(headers['subsampled']).value,
                        durationMs: row.getCell(headers['duration']).value,
                    };
                }
                if (rowNumber > 1) {
                    const val = row.getCell(headers['raw_samples']).value;
                    if (val !== null && val !== undefined && val !== "") {
                        samples.push(val);
                    }
                }
            });
            if (Object.keys(metadata).length > 0) {
                channels.push({
                    ...metadata,
                    channelNumber: channelNumber,
                    rawSamplesUv: encodeSamplesToFloat32Blob(samples)
                });
            }
        }
    }

    return {
        session: sessionData,
        channels: channels,
        annotations: annotations
    };
}

export async function processExcelFiles(window, filePaths) {
    if (!filePaths || filePaths.length === 0) {
        return {
            total: 0,
            imported: [],
            updated: [],
            alreadyImported: [],
            errors: [],
            sessionIds: [],
        };
    }

    const imported = [];
    const updated = [];
    const errors = [];

    for (const filePath of filePaths) {
        const fileName = path.basename(filePath);
        try {
            const excelData = await readExcelSession(filePath);
            const { session, channels, annotations } = excelData;
            const existedBefore =
                Session.findOneById(session.sessionId) != null ||
                Session.findSessionIdByInputFileName(session.inputFileName) != null;

            const savedSessionId = persistExcelData(session, channels, annotations);
            const displayFileName = session.inputFileName || fileName;
            if (savedSessionId != null) {
                const entry = {
                    sessionId: Number(savedSessionId),
                    fileName: displayFileName,
                };
                if (existedBefore) {
                    updated.push(entry);
                } else {
                    imported.push(entry);
                }
            } else {
                errors.push({ file: fileName, reason: 'Failed to save session from Excel' });
            }
        } catch (err) {
            console.error(`Error processing Excel ${filePath}:`, err);
            errors.push({ file: fileName, reason: err?.message || String(err) });
        }
    }

    const sessionIds = [...new Set(
        [...imported, ...updated]
            .map(item => item.sessionId)
            .filter(id => id != null)
    )];

    const importResult = {
        importId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        total: filePaths.length,
        imported,
        updated,
        alreadyImported: [],
        errors,
        sessionIds,
    };

    if (window && !window.isDestroyed()) {
        window.webContents.send("sessions:updated", {
            refresh: Date.now(),
            importResult,
        });
    }

    return importResult;
}