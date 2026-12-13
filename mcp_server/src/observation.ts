export interface FrameMeta {
  width: number;
  height: number;
  format: string;
}

export interface Frame {
  bytes: Buffer;
  meta: FrameMeta;
}

export class ObservationState {
  geometry: { width: number; height: number } | null = null;

  recordGeometry(width: number, height: number): void {
    if (width > 0 && height > 0) {
      this.geometry = { width, height };
    }
  }

  clearGeometry(): void {
    this.geometry = null;
  }
}
