import { BrowserWindow, dialog } from "electron"
import asTransaction from "../../../../persistence/transaction/index.js"
import { findKeyValue } from "../../../utils/json.util.js"
import { extractChannelsFromJson } from "../../../utils/channel.util.js"
import { encodeSamplesToFloat32Blob } from "../../../utils/samples-blob.util.js"
import Channel from "../../../../persistence/dao/channel.dao.js"
import Session from "../../../../persistence/dao/session.dao.js"
import Patient from "../../../../persistence/dao/patient.dao.js"
import { parseVietnameseDateTime } from "../../../utils/parse-time.util.js"
import Annotation from "../../../../persistence/dao/annotation.dao.js"
import Label from "../../../../persistence/dao/label.dao.js"
import { warnDeletionBeforeExport } from "../../../utils/warning.util.js"
import { saveSessionToExcel } from "../../file/writer/excel.writer.js"
import fs from "node:fs"
import path from "node:path"
import Store from "electron-store";
import { getInputFileName } from "../query/session.query.js";


export function processAndPersistData(inputFileName, data, contentHash) {
    return asTransaction(function (data, contentHash) {
        if (data && data._isNative) {
            let patientId = data.metadata.patientId
            const firstName = data.metadata.firstName
            const gender = data.metadata.gender || 'F'
            patientId = insertPatient(patientId, firstName, gender)
            const measurementType = data.metadata.measurementType || "UNKNOWN"
            const startTime = data.metadata.startTime
            const endTime = data.metadata.endTime

            let existingSessionId = Session.findSessionIdByInputFileName(inputFileName)
            if (existingSessionId) {
                Channel.deleteBySessionId(existingSessionId)
                const channels = data.channels.map(c => new Channel(
                    null,
                    existingSessionId,
                    c.channelNumber,
                    c.dataType,
                    c.samplesFloat32Buffer ?? encodeSamplesToFloat32Blob(c.samples),
                    c.samplingFrequencyKhz,
                    c.subsampledKhz,
                    c.durationMs
                ))
                Channel.insertBatch(channels)
                return existingSessionId
            }

            const sessionId = insertSession(patientId, measurementType, startTime, endTime, inputFileName, contentHash)
            const channels = data.channels.map(c => new Channel(
                null,
                sessionId,
                c.channelNumber,
                c.dataType,
                c.samplesFloat32Buffer ?? encodeSamplesToFloat32Blob(c.samples),
                c.samplingFrequencyKhz,
                c.subsampledKhz,
                c.durationMs
            ))
            Channel.insertBatch(channels)
            return sessionId
        }

        let patientId = findKeyValue(data, 'Patient ID')
        const firstName = findKeyValue(data, 'First Name')
        const gender = findKeyValue(data, 'Gender')?.toString()?.toUpperCase().startsWith('M')  ? 'M' : 'F'
        patientId = insertPatient(patientId, firstName, gender)
        let measurementType = findKeyValue(data, "Test")?.toString() || ""
        measurementType = measurementType.toUpperCase().includes("ECG") ? "ECG" :
            measurementType.toUpperCase().includes("EEG") ? "EEG" :
                measurementType.toUpperCase().includes("EMG") ? "EMG" : "UNKNOWN"
        const startTime = findKeyValue(data, "Acquisition Start Time")
        const endTime = findKeyValue(data, "Acquisition End Time")

        let existingSessionId = Session.findSessionIdByInputFileName(inputFileName)
        if (existingSessionId) {
            Channel.deleteBySessionId(existingSessionId)
            const channels = extractChannelsFromJson(data, existingSessionId)
            Channel.insertBatch(channels)
            return existingSessionId
        }

        const sessionId = insertSession(patientId, measurementType, startTime, endTime, inputFileName, contentHash)
        const channels  = extractChannelsFromJson(data, sessionId)
        Channel.insertBatch(channels)
        return sessionId
    })(data, contentHash)
}

function insertPatient(patientId, firstName, gender) {
    try {
        const findPatient = Patient.findOneById(patientId)
        if (findPatient) {
            return findPatient.patientId
        }
        const dao = new Patient(patientId, firstName, gender)
        dao.insert()
        return dao.patientId
    } catch (error) {
        console.error('Failed to insert patient:', error)
    }
}

function insertSession(patientId, measurementType, startTime, endTime, inputFileName, contentHash) {
    let parsedStartTime = startTime
    let parsedEndTime = endTime
    try {
        if (startTime.includes('SA') || startTime.includes('CH')) {
            parsedStartTime = parseVietnameseDateTime(startTime).toString()
        }
        if (endTime.includes('SA') || endTime.includes('CH')) {
            parsedEndTime = parseVietnameseDateTime(endTime).toString()
        }
        const dao = new Session(
            null,
            patientId,
            measurementType,
            parsedStartTime,
            parsedEndTime,
            'NEW',
            inputFileName,
            contentHash
        )
        dao.insert()
        return dao.sessionId
    } catch (error) {
        console.error('Failed to insert session:', error)
        return null
    }
}

export function updateSessionStatus(sessionId, status) {
    asTransaction(() => {
        const validStatuses = [
            'NEW',
            'IN_PROGRESS',
            'REQUEST_DOUBLE_CHECK',
            'WAIT_FOR_DOUBLE_CHECK',
            'NEEDS_REVISION',
            'STUDENT_COMPLETED',
            'DOCTOR_COMPLETED',
        ]

        if (!validStatuses.includes(status)) {
            throw new Error(`Invalid session status: ${status}`)
        }
        const currentSession = Session.findOneById(sessionId)
        if (!currentSession) {
            throw new Error(`Session with ID ${sessionId} not found`)
        }
        const isInDoubleCheckWorkflow = ['REQUEST_DOUBLE_CHECK', 'WAIT_FOR_DOUBLE_CHECK'].includes(currentSession.status)
        if (['DOCTOR_COMPLETED', 'STUDENT_COMPLETED'].includes(status) && isInDoubleCheckWorkflow) {
            const pendingCount = Channel.countPendingDoubleCheck(sessionId)
            if (pendingCount > 0) {
                throw new Error(`Cannot complete session. There are ${pendingCount} channels pending double check.`)
            }
        }
        if (['IN_PROGRESS', 'STUDENT_COMPLETED', 'DOCTOR_COMPLETED'].includes(currentSession.status) && status === 'NEW') {
            throw new Error(`Cannot change status of a completed/in-progress session to ${status}`)
        }

        if (status === 'DOCTOR_COMPLETED' && !isInDoubleCheckWorkflow) {
            Channel.updateDoubleCheckedBySessionId(sessionId, null)
        } else if (status === 'REQUEST_DOUBLE_CHECK') {
            Channel.updateDoubleCheckedBySessionId(sessionId, 0)
        }
        Session.update(sessionId, { status: status })
        notifySessionUpdate(sessionId)
    })()
}

export function toggleSessionExported(sessionId, exported) {
    asTransaction(() => {
        const currentSession = Session.findOneById(sessionId)
        if (!currentSession) {
            throw new Error(`Session with ID ${sessionId} not found`)
        }
        Session.update(sessionId, exported && currentSession.status === 'NEW'
            ? { exported: 1, status: 'IN_PROGRESS' }
            : { exported: exported ? 1 : 0 })
        notifySessionUpdate(sessionId)
    })()
}

export function persistExcelData(session, channels, annotations) {
    return asTransaction(() => {
        let sessionId = session.sessionId
        let inputFileName = session.inputFileName
        let targetStatus = session.status
        const foundById = Session.findOneById(sessionId)?.sessionId
        const foundFyInputFileName = Session.findSessionIdByInputFileName(inputFileName)
        sessionId = foundById != null? foundById: foundFyInputFileName != null? foundFyInputFileName: null
        const initialDoubleChecked =
            targetStatus === 'WAIT_FOR_DOUBLE_CHECK' || targetStatus === 'REQUEST_DOUBLE_CHECK'
                ? 0
                : targetStatus === 'DOCTOR_COMPLETED'
                    ? 1
                    : null
        if (sessionId != null) {
            Session.update(sessionId, {
                status: targetStatus,
                updated_at: session.updatedAt
            })
            if (initialDoubleChecked !== null) {
                Channel.updateDoubleCheckedBySessionId(sessionId, initialDoubleChecked)
            }
        } else {
            sessionId = session.sessionId
            let patient = Patient.findOneById(session.patientId)
            if (!patient) {
                new Patient(session.patientId, "Unknown", "U").insert()
            }
            new Session(
                sessionId,
                session.patientId,
                session.measurementType,
                session.startTime,
                session.endTime,
                targetStatus,
                session.inputFileName,
                null,
                new Date(session.updatedAt).toISOString()
            ).insert()
            if (channels && channels.length > 0) {
                const channelEntities = channels.map(ch => ({
                    channelId: ch.channelId,
                    sessionId: sessionId,
                    channelNumber: ch.channelNumber,
                    dataType: ch.dataType || 'Trace Data',
                    rawSamplesUv: ch.rawSamplesUv,
                    samplingFrequencyKhz: ch.samplingFrequencyKhz,
                    subsampledKhz: ch.subsampledKhz,
                    durationMs: ch.durationMs
                }))
                for (const ch of channelEntities) {
                    const stmt = Channel.db.prepare(`
                        INSERT OR REPLACE INTO channels (channel_id, session_id, channel_number, data_type, raw_samples_uv, sampling_frequency_khz, subsampled_khz, duration_ms, double_checked)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     `)
                    stmt.run(
                        ch.channelId,
                        ch.sessionId,
                        ch.channelNumber,
                        ch.dataType,
                        encodeSamplesToFloat32Blob(ch.rawSamplesUv),
                        ch.samplingFrequencyKhz,
                        ch.subsampledKhz,
                        ch.durationMs,
                        initialDoubleChecked
                    )
                }
            }
        }
        if (annotations && annotations.length > 0) {
            const annotationsByChannel = {}
            annotations.forEach(ann => {
                const chNum = ann.channelNumber
                if (!annotationsByChannel[chNum]) annotationsByChannel[chNum] = []
                annotationsByChannel[chNum].push(ann)
            })
            for (const [chNum, anns] of Object.entries(annotationsByChannel)) {
                const channelId = Channel.findChannelIdBySessionIdAndChanelNumber(sessionId, chNum)
                if (channelId) {
                    Annotation.deleteByChannelId(channelId)
                    for (const ann of anns) {
                        let labelObj = Label.findOneByName(ann.labelName)
                        if (!labelObj) {
                            labelObj = new Label(null, ann.labelName).insert()
                        }
                        new Annotation(
                            null,
                            channelId,
                            labelObj.labelId,
                            ann.startTime,
                            ann.endTime,
                            ann.note,
                            ann.needsRevision
                        ).insert()
                    }
                }
            }
        }

        return sessionId
    })()
}

export function enableDoubleCheckMode(channelId) {
    asTransaction(() => {
        const sessionId = Channel.findSessionIdByChannelId(channelId)
        Session.update(sessionId, { status: 'REQUEST_DOUBLE_CHECK' })
        Channel.updateDoubleCheckedBySessionId(sessionId, 0)
        notifySessionUpdate(sessionId)
    })()
}

export function disableDoubleCheckMode(channelId) {
    asTransaction(() => {
        const sessionId = Channel.findSessionIdByChannelId(channelId)
        Session.update(sessionId, { status: 'IN_PROGRESS' })
        Channel.updateDoubleCheckedBySessionId(sessionId, null)
        notifySessionUpdate(sessionId)
    })()
}

export function setChannelDoubleChecked(sessionId, channelId, isChecked) {
    asTransaction(() => {
        Channel.updateDoubleChecked(channelId, isChecked ? 1 : 0)
        if (isChecked && Channel.countPendingDoubleCheck(sessionId) === 0) {
            Session.update(sessionId, { status: 'DOCTOR_COMPLETED' })
        } else if (!isChecked) {
            const currentSession = Session.findOneById(sessionId)
            if (currentSession && currentSession.status === 'DOCTOR_COMPLETED') {
                Session.update(sessionId, { status: 'WAIT_FOR_DOUBLE_CHECK' })
            }
        }
        notifySessionUpdate(sessionId)
    })()
}

function notifySessionUpdate(sessionId) {
    const updatedSession = Session.findOneById(sessionId)
    if (updatedSession) {
        BrowserWindow.getAllWindows().forEach(win => {
            win.webContents.send('sessions:updated')
            win.webContents.send('session:status-updated', {
                sessionId: updatedSession.sessionId,
                status: updatedSession.status,
                updatedAt: updatedSession.updatedAt
            })
        })
    }
}

async function exportSessionDirectly(sessionId, inputFileName) {
    try {
        const inputFileNameSanitized = inputFileName.replace(path.extname(getInputFileName(sessionId)), '')
        const store = new Store();
        const lastExportDir = store.get('lastExportDir')
        let defaultPath = `${inputFileNameSanitized}.xlsx`
        if (lastExportDir) {
            defaultPath = path.join(lastExportDir, `${inputFileNameSanitized}.xlsx`)
        }
        const win = BrowserWindow.getFocusedWindow()
        const fileManager = await dialog.showSaveDialog(win, {
            title: 'Export Labels to Excel (Backup before Delete)',
            defaultPath: defaultPath,
            filters: [{ name: 'Excel Files', extensions: ['xlsx'] }]
        })
        if (fileManager.canceled || !fileManager.filePath) return false
        const chosenPath = fileManager.filePath
        const baseDir = path.dirname(chosenPath)
        store.set('lastExportDir', baseDir)
        const baseName = path.basename(chosenPath)
        const now = new Date()
        const day = String(now.getDate()).padStart(2, '0')
        const month = String(now.getMonth() + 1).padStart(2, '0')
        const year = now.getFullYear()
        const folderName = `${day}-${month}-${year}`
        const targetDir = path.join(baseDir, folderName)
        await fs.promises.mkdir(targetDir, { recursive: true })
        const targetPath = path.join(targetDir, baseName)
        await saveSessionToExcel(sessionId, targetPath)
        return true
    } catch (error) {
        console.error("Auto export failed:", error)
        dialog.showErrorBox('Export Error', `Could not backup session: ${error.message}`)
        return false
    }
}

export async function deleteSession(sessionId) {
    const session = Session.findOneById(sessionId)
    if (!session) {
        throw new Error(`Session with ID ${sessionId} not found`)
    }
    if (session.exported === 0 && session.status !== 'DOCTOR_COMPLETED' && session.status !== 'STUDENT_COMPLETED') {
        const wantToExport = warnDeletionBeforeExport(session.inputFileName)
        if (wantToExport === 0) {
            const exported = await exportSessionDirectly(sessionId, session.inputFileName)
            if (!exported) {
                return
            }
        } else if (wantToExport === 2) {
            return
        }
        await dialog.showMessageBox({
            message: "Session deleted successfully."
        })
    }

    return asTransaction(function (sessionId) {
        const channels = Channel.findBySessionId(sessionId)
        channels.forEach(channel => Annotation.deleteByChannelId(channel.channelId))
        Channel.deleteBySessionId(sessionId)
        Session.delete(sessionId)
        return sessionId
    })(sessionId)
}
