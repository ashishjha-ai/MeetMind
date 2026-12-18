export type TaskStatus = 'todo' | 'doing' | 'blocked' | 'done';
export interface Task {
  id: string; title: string; assignee: string; deadline: string; priority: 'low' | 'medium' | 'high' | '';
  status: TaskStatus; timestamp: string; quote: string; kind: 'explicit' | 'inferred' | 'manual'; createdAt: number;
}
export const STATUSES: { id: TaskStatus; label: string }[] = [
  { id: 'todo', label: 'To Do' }, { id: 'doing', label: 'In Progress' }, { id: 'blocked', label: 'Blocked' }, { id: 'done', label: 'Done' },
];
const KEY = 'mm_tasks';
export async function loadTasks(): Promise<Task[]> {
  const v = (await chrome.storage.local.get(KEY))[KEY];
  return Array.isArray(v) ? v.filter((t): t is Task => !!t && typeof t.id === 'string' && typeof t.title === 'string') : [];
}
export async function saveTasks(t: Task[]) { await chrome.storage.local.set({ [KEY]: t }); }
export const newTaskId = () => `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
/** Titles only count as duplicates when assignee and title match (case-insensitive), so re-running extraction does not double-save. */
export const isDuplicate = (list: Task[], t: Pick<Task, 'title' | 'assignee'>) =>
  list.some((x) => x.title.trim().toLowerCase() === t.title.trim().toLowerCase() && x.assignee.trim().toLowerCase() === t.assignee.trim().toLowerCase());
