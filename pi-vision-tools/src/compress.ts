import type { VisionConfig } from "./config.js";
import type { DecodedImage } from "./image.js";

export interface CompressionSettings {
	maxDim: number;
	jpegQuality: number;
}

const DEFAULT_MAX_DIM = 1568;
const DEFAULT_JPEG_QUALITY = 85;

export function readCompressionSettings(config?: VisionConfig): CompressionSettings {
	return {
		maxDim: config?.compression?.maxDim ?? DEFAULT_MAX_DIM,
		jpegQuality: config?.compression?.jpegQuality ?? DEFAULT_JPEG_QUALITY,
	};
}

// Minimal structural type for the bits of sharp we use.
interface SharpPipeline {
	resize(opts: { width?: number; height?: number; withoutEnlargement: boolean; fit: string }): SharpPipeline;
	removeAlpha(): SharpPipeline;
	jpeg(opts: { quality: number }): SharpPipeline;
	toBuffer(): Promise<Buffer>;
}
type SharpModule = (data: Buffer) => SharpPipeline;

const defaultSharpLoader = async (): Promise<SharpModule | null> => {
	try {
		// @ts-expect-error sharp is an optional dependency, may not be installed
		const mod = (await import("sharp")) as { default?: SharpModule } & SharpModule;
		return mod.default ?? (mod as unknown as SharpModule);
	} catch {
		return null;
	}
};

export async function compressImage(
	image: DecodedImage,
	settings: CompressionSettings,
	_sharpLoader: () => Promise<SharpModule | null> = defaultSharpLoader,
): Promise<DecodedImage> {
	let sharp: SharpModule | null;
	try {
		sharp = await _sharpLoader();
	} catch {
		return image;
	}
	if (!sharp) return image;

	try {
		const buf = await sharp(image.data)
			.resize({ width: settings.maxDim, height: settings.maxDim, withoutEnlargement: true, fit: "inside" })
			.removeAlpha()
			.jpeg({ quality: settings.jpegQuality })
			.toBuffer();
		return { data: buf, mimeType: "image/jpeg" };
	} catch {
		return image;
	}
}
