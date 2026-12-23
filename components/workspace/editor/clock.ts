"use client";

/**
 * The editor's one playhead. The player, the timeline's playhead line and the
 * time readout subscribe to it and update their own elements, so playback
 * never re-renders React sixty times a second.
 */
export class PlayClock {
  private listeners = new Set<(time: number, playing: boolean) => void>();
  private frame: number | null = null;
  private startedAt = 0;
  private startedFrom = 0;
  time = 0;
  playing = false;
  /** The film's length; play stops there. */
  total = 0;

  subscribe(listener: (time: number, playing: boolean) => void) {
    this.listeners.add(listener);
    listener(this.time, this.playing);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit() {
    for (const listener of [...this.listeners]) listener(this.time, this.playing);
  }

  seek(time: number) {
    this.time = Math.max(0, Math.min(this.total, time));
    if (this.playing) {
      this.startedAt = performance.now();
      this.startedFrom = this.time;
    }
    this.emit();
  }

  play() {
    if (this.playing) return;
    if (this.time >= this.total - 1e-3) this.time = 0;
    this.playing = true;
    this.startedAt = performance.now();
    this.startedFrom = this.time;
    const tick = () => {
      if (!this.playing) return;
      this.time = Math.min(this.total, this.startedFrom + (performance.now() - this.startedAt) / 1000);
      if (this.time >= this.total) {
        this.playing = false;
        this.emit();
        return;
      }
      this.emit();
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
    this.emit();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.emit();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  dispose() {
    this.pause();
    this.listeners.clear();
  }
}
