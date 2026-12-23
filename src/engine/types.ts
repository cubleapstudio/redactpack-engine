export type RotationDegrees = 0 | 90 | 180 | 270;

export interface SourceFile {
  id: string;
  name: string;
  bytes: Uint8Array;
  mimeType: string;
  kind: 'pdf' | 'image';
  pageCount: number;
}

export interface PageItem {
  id: string;
  sourceFileId: string;
  sourceFileName: string;
  /** 0-based page index within the source PDF (always 0 for images). */
  pageIndex: number;
  rotation: RotationDegrees;
  thumbnailUrl: string;
  width: number;
  height: number;
  kind: 'pdf' | 'image';
}

export type ToolMode = 'toolkit' | 'packer' | 'redactor' | 'offline';
