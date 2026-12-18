import {ipcMain, dialog, app, BrowserWindow} from "electron";
import {
    getAllSessions,
    getDefaultSession,
    getSessionsByPatientId,
    getChannelSignal
} from "../../../domain/services/data/query/session.query.js";
import {
    updateSessionStatus,
    setChannelDoubleChecked,
    enableDoubleCheckMode, deleteSession, disableDoubleCheckMode
} from "../../../domain/services/data/command/session.command.js";
import Store from "electron-store";
import path from "node:path";
import {processTxtFiles} from "../../../domain/services/file/reader/txt.reader.js";
import {processExcelFiles} from "../../../domain/services/file/reader/excel.reader.js";
import fs from "node:fs";

ipcMain.removeHandler('session:getInfo')
ipcMain.handle('session:getInfo', (event, sessionId) => {
    try {
        return getDefaultSession(sessionId)
    } catch (error) {
        dialog.showErrorBox('Error when loading workspace data of the session', error.message || String(error))
    }
})

ipcMain.removeHandler('channel:getSignal')
ipcMain.handle('channel:getSignal', (event, sessionId, channelId) => {
    try {
        const signalData = getChannelSignal(channelId);
        return { signal: signalData };
    } catch (error) {
        dialog.showErrorBox('Error when loading channel signal data', error.message || String(error))
    }
})

ipcMain.removeHandler('sessions:getPage')
ipcMain.handle('sessions:getPage', (event) => {
    try {
        return getAllSessions()
    } catch (error) {
        dialog.showErrorBox('Sessions Page Error', error.message || String(error))
    }
})

ipcMain.removeHandler('sessions:getByPatient')
ipcMain.handle('sessions:getByPatient', (event, patientId) => {
    try {
        return getSessionsByPatientId(patientId)
    } catch (error) {
        dialog.showErrorBox('Sessions By Patient Error', error.message || String(error))
    }
})

ipcMain.removeHandler('session:updateStatus')
ipcMain.handle('session:updateStatus', (event, sessionId, newStatus) => {
    try {
        updateSessionStatus(sessionId, newStatus)
    } catch (error) {
        dialog.showErrorBox('Update Session Status Error', error.message || String(error))
        throw error
    }
})

ipcMain.removeHandler('channel:enableDoubleCheck')
ipcMain.handle('channel:enableDoubleCheck', (event, channelId) => {
    try {
        enableDoubleCheckMode(channelId);
        return true;
    } catch (error) {
        dialog.showErrorBox('Enable Double Check Error', error.message || String(error));
        throw error;
    }
});

ipcMain.removeHandler('channel:disableDoubleCheck')
ipcMain.handle('channel:disableDoubleCheck', (event, channelId) => {
    try {
        disableDoubleCheckMode(channelId);
        return true;
    } catch (error) {
        dialog.showErrorBox('Disable Double Check Error', error.message || String(error));
        throw error;
    }
});

ipcMain.removeHandler('channel:setDoubleChecked')
ipcMain.handle('channel:setDoubleChecked', (event, sessionId, channelId, isChecked) => {
    try {
        setChannelDoubleChecked(sessionId, channelId, isChecked);
        return true;
    } catch (error) {
        console.error('Set Channel Double Checked Error', error);
        throw error;
    }
});

ipcMain.removeHandler('session:delete')
ipcMain.handle('session:delete', (event, sessionId) => {
    try {
        return deleteSession(sessionId);
    } catch (error) {
        throw error;
    }
});

ipcMain.removeHandler('file:importRaw')
ipcMain.handle("file:importRaw", async (event) => {
    const window = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    const store = new Store();
    const defaultDir = app.getPath('documents');
    let lastOpenedDir = store.get('userPreferences.lastRawDir') ?? defaultDir;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Import Raw Signal Files',
        defaultPath: lastOpenedDir,
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Text Files', extensions: ['txt'] }],
    })
    if (canceled || filePaths.length === 0) return { canceled: true };
    store.set('userPreferences.lastRawDir', path.dirname(filePaths[0]));
    return await processTxtFiles(window, filePaths);
});

ipcMain.removeHandler('file:importReviewed')
ipcMain.handle("file:importReviewed", async (event) => {
    const window = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    const store = new Store();
    const defaultDir = app.getPath('documents');
    let lastOpenedDir = store.get('userPreferences.lastExcelDir') ?? defaultDir;
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Import Reviewed Excel Files',
        defaultPath: lastOpenedDir,
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Excel Files', extensions: ['xlsx'] }],
    })
    if (canceled || filePaths.length === 0) return { canceled: true };
    store.set('userPreferences.lastExcelDir', path.dirname(filePaths[0]));
    return await processExcelFiles(window, filePaths);
});

ipcMain.removeHandler('file:openFolder')
ipcMain.handle("file:openFolder", async (event) => {
    const window = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    const store = new Store()
    const defaultDir = app.getPath('documents')
    let lastOpenedDir = store.get('userPreferences.lastOpenedDir')?? defaultDir
    const getAllFiles = async (dir) => {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true })
        const files = await Promise.all(entries.map(entry => {
            const res = path.join(dir, entry.name)
            if (entry.isDirectory()) {
                return getAllFiles(res)
            }
            const ext = path.extname(res).toLowerCase();
            return (ext === '.txt' || ext === '.xlsx') ? res : null
        }))
        return files.flat().filter(Boolean)
    }
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Open Folder',
        defaultPath: lastOpenedDir,
        properties: ['openDirectory'],
    })
    if (canceled || !filePaths || filePaths.length === 0) {
        return { canceled: true }
    }
    const folderPath = filePaths[0]
    lastOpenedDir = folderPath
    try {
        const filesInFolder = await getAllFiles(folderPath)
        const txtFiles = filesInFolder.filter(f => typeof f === 'string' && f.toLowerCase().endsWith('.txt'))
        const xlsxFiles = filesInFolder.filter(f => typeof f === 'string' && f.toLowerCase().endsWith('.xlsx'))
        if (txtFiles.length === 0 && xlsxFiles.length === 0) {
            await dialog.showMessageBox(window, {
                type: 'info',
                title: 'No Supported Files Found',
                message: 'The selected folder and its subdirectories contain no .txt or .xlsx files.',
            })
            return { canceled: true }
        }
        store.set('userPreferences.lastOpenedDir', lastOpenedDir)
        let txtResult = null
        let excelResult = null
        if (txtFiles.length > 0) {
            txtResult = await processTxtFiles(window, txtFiles)
        }
        if (xlsxFiles.length > 0) {
            excelResult = await processExcelFiles(window, xlsxFiles)
        }
        if (txtResult && excelResult) {
            const imported = [...(txtResult.imported || []), ...(excelResult.imported || [])]
            const updated = [...(txtResult.updated || []), ...(excelResult.updated || [])]
            const alreadyImported = [...(txtResult.alreadyImported || []), ...(excelResult.alreadyImported || [])]
            const errors = [...(txtResult.errors || []), ...(excelResult.errors || [])]
            return {
                importId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                total: (txtResult.total || 0) + (excelResult.total || 0),
                imported,
                updated,
                alreadyImported,
                errors,
                sessionIds: [...new Set([
                    ...(txtResult.sessionIds || []),
                    ...(excelResult.sessionIds || []),
                ])],
            }
        }
        return txtResult || excelResult
    } catch (err) {
        console.error('Error reading folder:', err)
        dialog.showErrorBox('Error Reading Folder', `An error occurred while reading the folder: ${err.message}`)
        return {
            total: 0,
            imported: [],
            alreadyImported: [],
            errors: [{ file: 'Open Folder', reason: err?.message || String(err) }],
            sessionIds: [],
        }
    }
});