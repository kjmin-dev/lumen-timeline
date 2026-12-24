// The documentation site's live demo, as its page mounts it, over the API that `?api=` names.
// verify-demo.mjs drives it.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { LiveDemo } from "../../apps/docs/src/demos/LiveDemo.tsx";

const api = new URLSearchParams(location.search).get("api") ?? location.origin;
createRoot(document.querySelector("#demo")).render(createElement(LiveDemo, { api }));
