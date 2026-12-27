declare module "pngjs" {
  export interface PngDecodeOptions {
    checkCRC?: boolean;
    skipRescale?: boolean;
  }
  export interface DecodedPng {
    width: number;
    height: number;
    data: Buffer;
  }
  export class PNG {
    width: number;
    height: number;
    data: Buffer;
    constructor(options?: { width?: number; height?: number });
    static sync: {
      read(buffer: Buffer, options?: PngDecodeOptions): DecodedPng;
      write(png: DecodedPng): Buffer;
    };
  }
}
