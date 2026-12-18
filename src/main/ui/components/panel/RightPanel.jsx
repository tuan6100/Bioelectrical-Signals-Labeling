import LabelTable from '../table/LabelTable.jsx';
import BottomControl from '../control/BottomControl.jsx';
import './RightPanel.css';
import TopControl from "../control/TopControl.jsx";

export default function RightPanel({
    session,
    annotations,
    samples,
    channelId,
    currentChannel,
    loading
}) {
    const hasPendingRevisions = Array.isArray(annotations) && annotations.some(a => a.needsRevision);
    // File name format: "<ID> - <time> - <muscle> - <state>.txt"; last two parts are muscle and state
    const nameParts = (session?.inputFileName || '').replace(/\.[^.]+$/, '').split(' - ');
    const muscleInfo = nameParts.length >= 4 ? nameParts.slice(-2).join(' - ') : '-';

    const hasDoubleCheckChannels = Array.isArray(session?.channels) && session.channels.some(c => c.doubleChecked != null);
    const showRevisionCheckbox =
        ['WAIT_FOR_DOUBLE_CHECK', 'NEEDS_REVISION'].includes(session?.sessionStatus) ||
        (session?.sessionStatus === 'DOCTOR_COMPLETED' && hasDoubleCheckChannels);

    return (
        <div className="right-panel-root">
            {loading ? (
                <div className="right-panel-content">
                    <div className="panel-box panel-table">
                        <div className="table-placeholder">
                            <div className="table-spinner" />
                            <div>Loading labels...</div>
                        </div>
                    </div>
                </div>
            ) : session ? (
                <>
                    <TopControl sessionId={session.sessionId} />

                    <div className="panel-box">
                        <div className="patient-grid">
                            <div><strong>Patient name:</strong> {session.patientFirstName}</div>
                            <div><strong>Gender:</strong> {session.patientGender === "M" ? 'Male' : 'Female'}</div>
                            <div><strong>Start time:</strong> {session.sessionStartTime}</div>
                            <div><strong>End time:</strong> {session.sessionEndTime}</div>
                            <div><strong>Status:</strong> {session.sessionStatus}</div>
                            <div><strong>Muscle:</strong> {muscleInfo}</div>
                        </div>
                    </div>

                    <div className="right-panel-content">
                        <div className="panel-box panel-table">
                            <LabelTable
                                channelId={channelId}
                                annotations={annotations}
                                samples={samples}
                                sessionStatus={session.sessionStatus}
                                showRevisionCheckbox={showRevisionCheckbox}
                                loading={loading}
                            />
                        </div>
                        <BottomControl
                            session={session}
                            channelId={channelId}
                            channelDoubleChecked={currentChannel ? currentChannel.doubleChecked : null}
                            hasDoubleCheckChannels={hasDoubleCheckChannels}
                            hasPendingRevisions={hasPendingRevisions}
                        />
                    </div>
                </>
            ) : (
                <div className="no-session-placeholder">
                    <span className="muted">No session selected</span>
                </div>
            )}
        </div>
    );
}