import assert from "node:assert/strict";
import { test } from "node:test";
import { newApproval } from "../src/approvals.ts";
import { parseProbe, videoType } from "../src/video.ts";

test("parseProbe: duration and dimensions, turned when the video is rotated", () => {
  const probe = (rotation?: number) =>
    JSON.stringify({
      streams: [
        { codec_type: "audio" },
        { codec_type: "video", width: 1920, height: 1080, ...(rotation === undefined ? {} : { side_data_list: [{ rotation }] }) },
      ],
      format: { duration: "4.237" },
    });
  assert.deepEqual(parseProbe(probe()), { duration: 4.2, width: 1920, height: 1080 });
  assert.deepEqual(parseProbe(probe(-90)), { duration: 4.2, width: 1080, height: 1920 }); // filmed upright on a phone
  assert.deepEqual(parseProbe(JSON.stringify({ streams: [] })), { duration: null, width: null, height: null });
  assert.equal(videoType("/x/a.MOV"), "video/quicktime");
  assert.equal(videoType("/x/a.mp4"), "video/mp4");
});

test("a question takes at most two short MP4/MOV videos", () => {
  const v = (path: string, size = 1000) => ({ path, size, duration: 3, width: 10, height: 10, poster: null });
  const ok = newApproval({ question: "Ce rendu ?", project: "p", terminal: "t", videos: [v("/x/a.mp4"), v("/x/b.mov")] }, [], 1);
  assert.equal(ok.videos?.length, 2);
  assert.throws(
    () => newApproval({ question: "q", project: "p", terminal: "t", videos: [v("/x/a.mp4"), v("/x/b.mp4"), v("/x/c.mp4")] }, [], 1),
    /at most 2/,
  );
  assert.throws(() => newApproval({ question: "q", project: "p", terminal: "t", videos: [v("/x/a.avi")] }, [], 1), /MP4\/MOV/);
  assert.throws(() => newApproval({ question: "q", project: "p", terminal: "t", videos: [v("/x/a.mp4", 60 * 1048576)] }, [], 1), /50 MB/);
});
