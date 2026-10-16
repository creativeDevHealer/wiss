export interface LiveNotesContent {
  summary: string;
  key_points: string[];
  decisions: string[];
  action_items: { text: string; owner: string | null; due: string | null }[];
  open_questions: string[];
}

export interface LiveNotesSnapshot extends LiveNotesContent {
  as_of_ms: number;
  updated_at: string;
  revision: number;
}

export interface LiveNotesResponse {
  notes: LiveNotesSnapshot | null;
  updating: boolean;
  pending?: boolean;
}
