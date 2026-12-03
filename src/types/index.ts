export interface Segment { id: string; startMs: number; text: string }
export interface ChatMsg { role: 'user' | 'assistant'; content: string; error?: boolean }
export type RecState = 'idle' | 'recording' | 'paused';
