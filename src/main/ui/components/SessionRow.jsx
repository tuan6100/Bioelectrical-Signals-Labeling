import StatusBadge from './StatusBadge';
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faTrash } from "@fortawesome/free-solid-svg-icons";

export default function SessionRow({
    session,
    index,
    onOpenSession,
    onDelete,
    highlightType = null,
    isFocused = false,
}) {
    const no = index + 1;
    const statusRaw = (session.status || '').toUpperCase();
    const patientId = session.patient?.id ?? session.patientId ?? '-';
    const patientName = session.patient?.name ?? session.patientName ?? '-';
    const isChecked = ['STUDENT_COMPLETED', 'DOCTOR_COMPLETED'].includes(statusRaw);

    const handleDelete = (e) => {
        e.stopPropagation();
        onDelete(session.sessionId);
    };

    const rowClasses = [
        'session-row',
        `session-status-${(session.status || '').toLowerCase()}`,
        highlightType ? `session-row-highlight-${highlightType}` : '',
        isFocused ? 'session-row-highlight-focused' : '',
    ].filter(Boolean).join(' ');

    return (
        <tr
            key={session.sessionId}
            data-session-id={session.sessionId}
            className={rowClasses}
            onClick={() => onOpenSession(session.sessionId)}
            style={{ cursor: 'pointer', borderBottom: '1px solid #eee' }}
        >
            <td style={{ padding: '10px' }}>{no}</td>
            <td style={{ padding: '10px' }}>{patientName}</td>
            <td style={{ padding: '10px' }}>{patientId}</td>
            <td style={{ padding: '10px' }}>{session.startTime || '-'}</td>
            <td style={{ padding: '10px' }}>
                <span className="session-file-cell">
                    <span>{session.inputFileName || '-'}</span>
                    {highlightType === 'imported' && (
                        <span className="session-highlight-tag session-highlight-tag-imported">New</span>
                    )}
                    {highlightType === 'updated' && (
                        <span className="session-highlight-tag session-highlight-tag-updated">Updated</span>
                    )}
                    {highlightType === 'existing' && (
                        <span className="session-highlight-tag session-highlight-tag-existing">Existing</span>
                    )}
                </span>
            </td>
            <td style={{ padding: '10px', textAlign: 'center' }}>
                {isChecked ? '✓' : ''}
            </td>
            <td style={{ padding: '10px' }}>
                <StatusBadge status={session.status} />
            </td>
            <td style={{ padding: '10px', textAlign: 'center' }}>
                <button
                    onClick={handleDelete}
                    style={{
                        background: 'none',
                        border: 'none',
                        color: '#dc3545',
                        cursor: 'pointer',
                        fontSize: '1rem',
                        padding: '5px 10px',
                        transition: 'color 0.2s'
                    }}
                    onMouseEnter={(e) => e.target.style.color = '#a02622'}
                    onMouseLeave={(e) => e.target.style.color = '#dc3545'}
                    title="Delete session"
                >
                    <FontAwesomeIcon icon={faTrash} />
                </button>
            </td>
        </tr>
    );
}