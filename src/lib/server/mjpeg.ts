/** Extract one JPEG from a multipart MJPEG response, with bounded memory. */
export async function firstJpeg(response: Response): Promise<Uint8Array<ArrayBuffer>> {
	if (!response.body) throw new Error('Empty camera response');
	const reader = response.body.getReader();
	let data = Buffer.alloc(0);
	const limit = 2 * 1024 * 1024;
	const multipart = /^multipart\//i.test(response.headers.get('content-type') || '');
	let bodyStart: number | undefined;
	let contentLength: number | undefined;
	let scanOffset = 0;
	let jpegStart = -1;
	let depth = 0;
	try {
		while (data.length < limit) {
			const { value, done } = await reader.read();
			if (done) break;
			data = Buffer.concat([data, value.subarray(0, limit - data.length)]);
			if (multipart && bodyStart === undefined) {
				const headerEnd = data.indexOf('\r\n\r\n');
				if (headerEnd < 0) continue;
				bodyStart = headerEnd + 4;
				scanOffset = bodyStart;
				const length = data.subarray(0, headerEnd).toString('latin1')
					.match(/^Content-Length:[ \t]*([^\r\n]*)/im)?.[1]?.trim();
				if (length !== undefined) {
					contentLength = Number(length);
					if (!/^\d+$/.test(length) || !Number.isSafeInteger(contentLength) ||
						contentLength < 4 || bodyStart + contentLength > limit) {
						throw new Error('Invalid JPEG Content-Length or snapshot size limit');
					}
				}
			}
			if (contentLength !== undefined && bodyStart !== undefined) {
				if (data.length < bodyStart + contentLength) continue;
				const frame = data.subarray(bodyStart, bodyStart + contentLength);
				if (frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(frame.length - 2) !== 0xffd9) {
					throw new Error('Invalid JPEG frame');
				}
				return new Uint8Array(frame);
			}
			// Embedded EXIF thumbnails have their own SOI/EOI pair.
			for (; scanOffset + 1 < data.length; scanOffset++) {
				if (data[scanOffset] !== 0xff) continue;
				const marker = data[scanOffset + 1];
				if (marker === 0xd8) {
					if (depth === 0) jpegStart = scanOffset;
					depth++;
					scanOffset++;
				} else if (marker === 0xd9 && depth > 0) {
					depth--;
					if (depth === 0) return new Uint8Array(data.subarray(jpegStart, scanOffset + 2));
					scanOffset++;
				}
			}
		}
		throw new Error('No complete JPEG within snapshot size limit');
	} finally {
		await reader.cancel().catch(() => {});
	}
}
