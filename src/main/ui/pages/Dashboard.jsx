import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useNavigate } from 'react-router-dom';
import { useDispatch } from 'react-redux';
import "./Dashboard.css";

import DashboardHeader from "../components/DashboardHeader";
import SearchToolbar from "../components/SearchToolbar";
import SessionsTable from "../components/SessionsTable";
import ActionToolbar from "../components/ActionToolbar";
import { useSessionFilter } from "../hooks/useSessionFilter";
import { useTableSort } from "../hooks/useTableSort";

import { biosignalApi, useGetAllSessionsQuery, useDeleteSessionMutation } from "../redux/api/index.js";

const HIGHLIGHT_DURATION_MS = 8000;
const MAX_VISIBLE_LOCATE_PILLS = 6;

export default function Dashboard() {
    const navigate = useNavigate();
    const dispatch = useDispatch();
    const [query, setQuery] = useState("");
    const { data: sessions = [], isLoading: loading, error, refetch } = useGetAllSessionsQuery(undefined, { refetchOnMountOrArgChange: true });
    const [deleteSession] = useDeleteSessionMutation();
    const filteredSessions = useSessionFilter(sessions, query);

    const {
        sortedData,
        sortConfig,
        handleSort
    } = useTableSort(filteredSessions);

    const [importNotice, setImportNotice] = useState(null);
    const [highlightedSessions, setHighlightedSessions] = useState({});
    const [focusedSessionId, setFocusedSessionId] = useState(null);
    const [pendingScrollSessionId, setPendingScrollSessionId] = useState(null);

    const tableContainerRef = useRef(null);
    const highlightTimerRef = useRef(null);
    const lastHandledImportIdRef = useRef(null);

    const sessionRowIndexMap = useMemo(() => {
        const map = new Map();
        sortedData.forEach((s, idx) => {
            map.set(String(s.sessionId), idx + 1);
        });
        return map;
    }, [sortedData]);

    const scheduleHighlightClear = useCallback(() => {
        if (highlightTimerRef.current) {
            clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = setTimeout(() => {
            setHighlightedSessions({});
            setFocusedSessionId(null);
        }, HIGHLIGHT_DURATION_MS);
    }, []);

    const dismissImportNotice = useCallback(() => {
        if (highlightTimerRef.current) {
            clearTimeout(highlightTimerRef.current);
            highlightTimerRef.current = null;
        }
        setImportNotice(null);
        setHighlightedSessions({});
        setFocusedSessionId(null);
        setPendingScrollSessionId(null);
    }, []);

    const applyImportResult = useCallback((result) => {
        if (!result || result.canceled) return;
        const imported = Array.isArray(result.imported) ? result.imported : [];
        const updated = Array.isArray(result.updated) ? result.updated : [];
        const alreadyImported = Array.isArray(result.alreadyImported) ? result.alreadyImported : [];
        const errors = Array.isArray(result.errors) ? result.errors : [];
        if (imported.length === 0 && updated.length === 0 && alreadyImported.length === 0 && errors.length === 0) {
            return;
        }
        if (result.importId && lastHandledImportIdRef.current === result.importId) {
            return;
        }
        if (result.importId) {
            lastHandledImportIdRef.current = result.importId;
        }

        const nextHighlights = {};
        alreadyImported.forEach((item) => {
            if (item?.sessionId != null) {
                nextHighlights[String(item.sessionId)] = 'existing';
            }
        });
        updated.forEach((item) => {
            if (item?.sessionId != null) {
                nextHighlights[String(item.sessionId)] = 'updated';
            }
        });
        imported.forEach((item) => {
            if (item?.sessionId != null) {
                nextHighlights[String(item.sessionId)] = 'imported';
            }
        });

        const primaryId =
            imported.find((item) => item?.sessionId != null)?.sessionId ??
            updated.find((item) => item?.sessionId != null)?.sessionId ??
            alreadyImported.find((item) => item?.sessionId != null)?.sessionId ??
            null;

        setImportNotice({
            total: result.total ?? (imported.length + updated.length + alreadyImported.length + errors.length),
            imported,
            updated,
            alreadyImported,
            errors,
        });
        setHighlightedSessions(nextHighlights);
        setFocusedSessionId(primaryId != null ? String(primaryId) : null);
        if (primaryId != null) {
            setPendingScrollSessionId(String(primaryId));
            scheduleHighlightClear();
        }
    }, [scheduleHighlightClear]);

    const locateSession = useCallback((sessionId, type = 'imported') => {
        if (sessionId == null) return;
        const idStr = String(sessionId);
        setHighlightedSessions((prev) => ({
            ...prev,
            [idStr]: prev[idStr] || type,
        }));
        setFocusedSessionId(idStr);
        if (query.trim() && !sessionRowIndexMap.has(idStr)) {
            setQuery("");
        }
        setPendingScrollSessionId(idStr);
        scheduleHighlightClear();
    }, [query, sessionRowIndexMap, scheduleHighlightClear]);

    useEffect(() => {
        if (!pendingScrollSessionId) return;
        if (!sessionRowIndexMap.has(pendingScrollSessionId)) return;

        const frameId = requestAnimationFrame(() => {
            const container = tableContainerRef.current;
            if (!container) return;
            const selector = `tr[data-session-id="${pendingScrollSessionId.replace(/"/g, '\\"')}"]`;
            const rowEl = container.querySelector(selector);
            if (rowEl) {
                rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            setPendingScrollSessionId(null);
        });

        return () => cancelAnimationFrame(frameId);
    }, [pendingScrollSessionId, sessionRowIndexMap]);

    useEffect(() => {
        return () => {
            if (highlightTimerRef.current) {
                clearTimeout(highlightTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        let cleanupSessions;
        let cleanupStatus;
        if (window.biosignalApi?.on) {
            cleanupSessions = window.biosignalApi.on.sessionsUpdated((payload) => {
                refetch();
                if (payload?.importResult) {
                    applyImportResult(payload.importResult);
                }
            });
            cleanupStatus = window.biosignalApi.on.sessionStatusUpdated((updatedSession) => {
                if (!updatedSession?.sessionId) return;
                dispatch(
                    biosignalApi.util.updateQueryData('getAllSessions', undefined, (draftSessions) => {
                        const sessionToUpdate = draftSessions.find(s => s.sessionId === updatedSession.sessionId);
                        if (sessionToUpdate) {
                            sessionToUpdate.status = updatedSession.status;
                            sessionToUpdate.updatedAt = updatedSession.updatedAt;
                        }
                    })
                );
            });
        }
        return () => {
            if (typeof cleanupSessions === 'function') cleanupSessions();
            if (typeof cleanupStatus === 'function') cleanupStatus();
        };
    }, [dispatch, refetch, applyImportResult]);

    const handleOpenSession = (sessionId) => {
        navigate(`/sessions/${sessionId}`);
    };

    const handleDeleteSession = async (sessionId) => {
        try {
            await deleteSession(sessionId).unwrap();
        } catch (e) {
            window.alert('Failed to delete session.');
            console.error(e);
        }
    };

    const handleFileAction = async (actionFn) => {
        if (loading) return;
        if (!window.biosignalApi?.head) {
            return;
        }
        try {
            const result = await actionFn();
            if (result && !result.canceled) {
                applyImportResult(result);
                refetch();
            }
        } catch (e) {
            console.error("File action error:", e);
        }
    };

    const renderImportNotice = () => {
        if (!importNotice) return null;

        const { imported = [], updated = [], alreadyImported = [], errors = [] } = importNotice;
        const summaryParts = [];
        if (imported.length > 0) summaryParts.push(`Imported ${imported.length} file(s)`);
        if (updated.length > 0) summaryParts.push(`Updated ${updated.length} session(s)`);
        if (alreadyImported.length > 0) summaryParts.push(`${alreadyImported.length} already imported`);
        if (errors.length > 0) summaryParts.push(`${errors.length} failed`);

        let variant = 'success';
        if (errors.length > 0 && imported.length === 0 && updated.length === 0 && alreadyImported.length === 0) {
            variant = 'error';
        } else if (errors.length > 0 || (imported.length === 0 && updated.length === 0 && alreadyImported.length > 0)) {
            variant = 'warning';
        }

        const locateItems = [
            ...imported.map((item) => ({ ...item, type: 'imported' })),
            ...updated.map((item) => ({ ...item, type: 'updated' })),
            ...alreadyImported.map((item) => ({ ...item, type: 'existing' })),
        ].filter((item) => item.sessionId != null);

        const hiddenByFilterCount = query.trim()
            ? locateItems.filter((item) => !sessionRowIndexMap.has(String(item.sessionId))).length
            : 0;

        return (
            <div className={`import-notice import-notice-${variant}`} role="status">
                <div className="import-notice-header">
                    <span className="import-notice-summary">{summaryParts.join(' • ')}</span>
                    <div className="import-notice-actions">
                        {hiddenByFilterCount > 0 && (
                            <button
                                type="button"
                                className="import-notice-action-btn"
                                onClick={() => {
                                    setQuery("");
                                    if (locateItems[0]) {
                                        setPendingScrollSessionId(String(locateItems[0].sessionId));
                                    }
                                }}
                            >
                                Clear filter to locate ({hiddenByFilterCount})
                            </button>
                        )}
                        <button
                            type="button"
                            className="import-notice-close"
                            onClick={dismissImportNotice}
                            aria-label="Dismiss notification"
                            title="Dismiss"
                        >
                            ×
                        </button>
                    </div>
                </div>

                {locateItems.length > 0 && (
                    <div className="import-notice-pills">
                        {locateItems.slice(0, MAX_VISIBLE_LOCATE_PILLS).map((item, idx) => {
                            const rowNo = sessionRowIndexMap.get(String(item.sessionId));
                            const isActive = focusedSessionId === String(item.sessionId);
                            return (
                                <button
                                    key={`${item.type}-${item.sessionId}-${idx}`}
                                    type="button"
                                    className={`import-locate-pill import-locate-pill-${item.type}${isActive ? ' active' : ''}`}
                                    onClick={() => locateSession(item.sessionId, item.type)}
                                    title={`Scroll to ${item.fileName}${rowNo ? ` (Row #${rowNo})` : ''}`}
                                >
                                    <span className="import-locate-pill-name">{item.fileName}</span>
                                    {rowNo != null && (
                                        <span className="import-locate-pill-row">#{rowNo}</span>
                                    )}
                                </button>
                            );
                        })}
                        {locateItems.length > MAX_VISIBLE_LOCATE_PILLS && (
                            <span className="import-locate-more">
                                +{locateItems.length - MAX_VISIBLE_LOCATE_PILLS} more
                            </span>
                        )}
                    </div>
                )}

                {errors.length > 0 && (
                    <ul className="import-notice-errors">
                        {errors.slice(0, 5).map((err, idx) => (
                            <li key={`${err.file}-${idx}`}>
                                <strong>{err.file}:</strong> {err.reason}
                            </li>
                        ))}
                        {errors.length > 5 && (
                            <li>…and {errors.length - 5} more error(s)</li>
                        )}
                    </ul>
                )}
            </div>
        );
    };

    return (
        <div className="start-page-root dashboard-container">
            <main className="start-page-main dashboard-main">
                <div className="dashboard-wrapper">
                    <DashboardHeader />

                    <div className="dashboard-sessions-block sessions-block-container">
                        <SearchToolbar
                            query={query}
                            onQueryChange={setQuery}
                            onRefresh={refetch}
                            loading={loading}
                        />

                        {renderImportNotice()}

                        {error && <div className="start-page-error">{error}</div>}

                        {loading && sessions.length === 0 && (
                            <div className="start-page-placeholder">Loading sessions…</div>
                        )}

                        {!loading && sessions.length === 0 && (
                            <div className="start-page-placeholder">No sessions found.</div>
                        )}

                        <SessionsTable
                            sessions={sortedData}
                            sortConfig={sortConfig}
                            onSort={handleSort}
                            onOpenSession={handleOpenSession}
                            onDelete={handleDeleteSession}
                            highlightedSessions={highlightedSessions}
                            focusedSessionId={focusedSessionId}
                            containerRef={tableContainerRef}
                        />

                        <div className="dashboard-sessions-footer footer-stats">
                            Total {filteredSessions.length} file(s)
                        </div>

                        <ActionToolbar
                            onImportRaw={() => handleFileAction(() => window.biosignalApi?.head?.importRaw())}
                            onImportReviewed={() => handleFileAction(() => window.biosignalApi?.head?.importReviewed())}
                            onOpenFolder={() => handleFileAction(() => window.biosignalApi?.head?.openFolder())}
                        />
                    </div>
                </div>
            </main>
        </div>
    );
}