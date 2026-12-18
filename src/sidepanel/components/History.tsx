/**
 * Past meetings saved on this computer. Open one to load its transcript back
 * into the panel, export it as Markdown, or delete it. Local storage only.
 */
import { meetingStats, type MeetingSession } from '../../services/meetings';
import { fmtTime } from '../../services/storage';

interface Props {
  open: boolean;
  sessions: MeetingSession[];
  currentId: string | null;
  onClose: () => void;
  onOpen: (s: MeetingSession) => void;
  onDelete: (s: MeetingSession) => void;
  onExport: (s: MeetingSession) => void;
}

export default function History({ open, sessions, currentId, onClose, onOpen, onDelete, onExport }: Props) {
  return (
    <aside className={`panel ${open ? 'open' : ''}`} aria-hidden={!open} aria-label="Past meetings"
      {...(open ? {} : { inert: '' as unknown as boolean })}>
      <header className="chat-head">
        <strong>🗂 Past meetings</strong>
        <button className="icon-btn sm" onClick={onClose} aria-label="Close history">✕</button>
      </header>
      <p className="hint">Saved only on this computer. Open one to bring its transcript back.</p>
      <div className="panel-body">
        {!sessions.length && (
          <div className="empty-state">
            <div className="empty-orb" aria-hidden>🗂</div>
            <p><b>No saved meetings yet</b></p>
            <p className="hint">Record a meeting, give it a title, then press <b>Save</b>. It will appear here.</p>
          </div>
        )}
        {sessions.map((s) => {
          const stats = meetingStats(s.segments, s.durationMs, s.bookmarks);
          return (
            <article key={s.id} className={`history-card ${s.id === currentId ? 'current' : ''}`}>
              <div className="row">
                <strong className="grow">{s.title}</strong>
                {s.id === currentId && <span className="badge">open now</span>}
              </div>
              <p className="hint">
                {new Date(s.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
                {' · '}{fmtTime(stats.durationMs)} · {stats.words} words
                {stats.bookmarks ? ` · ⭐ ${stats.bookmarks}` : ''}
                {s.summary ? ' · summary saved' : ''}
              </p>
              <div className="row">
                <button className="ghost sm" onClick={() => onOpen(s)}>Open</button>
                <button className="ghost sm" onClick={() => onExport(s)}>Export .md</button>
                <button className="link danger" onClick={() => { if (confirm(`Delete “${s.title}”? This cannot be undone.`)) onDelete(s); }}>Delete</button>
              </div>
            </article>
          );
        })}
      </div>
    </aside>
  );
}
