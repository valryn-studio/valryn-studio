/*
  The job row the serial worker runs, and the events it publishes as a job moves.
*/

export interface QueueJob {
  id: string;
  project_id: string;
  backend_id: string | null;
  type:
    | "video_generate"
    | "image_generate"
    | "audio_tts"
    | "audio_generate"
    | "assemble"
    | "audio_enhance"
    | "audio_transcribe"
    | "video_matte"
    | "video_upscale"
    | "motion_render"
    | "face_check"
    | "face_fix"
    | "modal_warmup"
    | "modal_idle";
  status: "queued" | "running" | "done" | "failed" | "canceled";
  params_json: string;
  remote_id: string | null;
  progress: number;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  wake_ms: number | null;
  exec_ms: number | null;
}

export interface QueueEvent {
  jobId?: string;
  projectId?: string;
  type?: string;
  status?: string;
  progress?: number;
  step?: number;
  totalSteps?: number;
  error?: string;
  message?: string;
  result?: any;
  backend?: {
    available: boolean;
    name?: string;
    url?: string;
    reason?: string;
    kind?: "modal" | "local" | "fal" | "runninghub";
  };
}

export type ProgressListener = (event: QueueEvent) => void;
