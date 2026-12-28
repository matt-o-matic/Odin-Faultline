import { withApiActivity } from "./api-activity.js";

export function openApiStream(url: string): EventSource {
  const stream = new EventSource(url);
  void withApiActivity((signal) => new Promise<void>((resolve) => {
    const finish = () => {
      stream.removeEventListener("open", finish);
      stream.removeEventListener("error", finish);
      signal.removeEventListener("abort", close);
      resolve();
    };
    const closeStream = stream.close.bind(stream);
    const close = () => { closeStream(); finish(); };
    stream.close = close;
    stream.addEventListener("open", finish);
    stream.addEventListener("error", finish);
    signal.addEventListener("abort", close, { once: true });
  }), { workingMode: "passive" }).catch(() => undefined);
  return stream;
}
