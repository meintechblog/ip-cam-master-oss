import { expect, it, vi } from 'vitest';
import { firstJpeg } from './mjpeg';

it('extracts one JPEG across chunk boundaries and cancels the stream', async () => {
	const cancel = vi.fn();
	const stream = new ReadableStream({
		start(controller) {
			for (const bytes of [[1, 0xff], [0xd8, 2, 3, 0xff], [0xd9, 4]]) {
				controller.enqueue(new Uint8Array(bytes));
			}
		},
		cancel
	});
	expect(await firstJpeg(new Response(stream))).toEqual(new Uint8Array([0xff, 0xd8, 2, 3, 0xff, 0xd9]));
	expect(cancel).toHaveBeenCalledOnce();
});

it('rejects an oversized response and cancels it', async () => {
	const cancel = vi.fn();
	const stream = new ReadableStream({
		start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024)); }, cancel
	});
	await expect(firstJpeg(new Response(stream))).rejects.toThrow('size limit');
	expect(cancel).toHaveBeenCalledOnce();
});

it.each([true, false])('keeps an embedded EXIF thumbnail inside the outer JPEG (Content-Length=%s)', async (withLength) => {
	const frame = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd8, 2, 0xff, 0xd9, 3, 0xff, 0xd9]);
	const header = Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\n${withLength ? `Content-Length: ${frame.length}\r\n` : ''}\r\n`);
	const cancel = vi.fn();
	const stream = new ReadableStream({
		start(controller) {
			// Single-byte chunks also exercise split headers and markers.
			for (const byte of Buffer.concat([header, frame, Buffer.from('\r\n--frame\r\n')])) {
				controller.enqueue(Uint8Array.of(byte));
			}
		}, cancel
	});
	const result = await firstJpeg(new Response(stream, { headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' } }));
	expect(result).toEqual(new Uint8Array(frame));
	expect(cancel).toHaveBeenCalledOnce();
});

it('uses Content-Length even when metadata contains an unmatched EOI marker', async () => {
	const frame = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9, 2, 0xff, 0xd9]);
	const bytes = Buffer.concat([Buffer.from(`--frame\r\nContent-Length: ${frame.length}\r\n\r\n`), frame]);
	expect(await firstJpeg(new Response(bytes, { headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' } })))
		.toEqual(new Uint8Array(frame));
});

it.each(['2097152', 'invalid', '-1', '3'])('rejects invalid multipart frame length %s', async (length) => {
	await expect(firstJpeg(new Response(`--frame\r\nContent-Length: ${length}\r\n\r\n`, {
		headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' }
	}))).rejects.toThrow('Content-Length');
});
