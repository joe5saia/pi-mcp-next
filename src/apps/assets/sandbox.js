// Sandbox proxy of an MCP App view: the outer frame, on an origin of its own, around the frame that
// runs the app's HTML. It loads the HTML it is handed and relays every other message. The content
// security policy of the app is the one this document was served with, which the inner frame inherits.
(() => {
	const HOST_ORIGIN = "__HOST_ORIGIN__";
	const OWN_ORIGIN = location.origin;
	if (window.self === window.top) throw new Error("The sandbox proxy only runs in a frame.");
	// The host is on another origin, so reaching into it must fail.
	try {
		void window.top.document;
		throw new Error("isolated");
	} catch (error) {
		if (error instanceof Error && error.message === "isolated") throw new Error("The sandbox is not isolated from its host.");
	}

	const inner = document.createElement("iframe");
	inner.style = "width:100%; height:100%; border:none;";
	inner.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
	document.body.append(inner);

	addEventListener("message", (event) => {
		if (event.source === window.parent) {
			if (event.origin !== HOST_ORIGIN) return;
			const message = event.data;
			if (message && message.method === "ui/notifications/sandbox-resource-ready") {
				const { html, permissions } = message.params ?? {};
				const allow = Object.entries({
					camera: "camera",
					microphone: "microphone",
					geolocation: "geolocation",
					clipboardWrite: "clipboard-write",
				})
					.filter(([key]) => permissions && permissions[key])
					.map(([, feature]) => feature)
					.join("; ");
				if (allow) inner.setAttribute("allow", allow);
				if (typeof html !== "string") return;
				const doc = inner.contentDocument;
				if (doc) {
					doc.open();
					doc.write(html);
					doc.close();
				} else inner.srcdoc = html;
				return;
			}
			if (message && typeof message.method === "string" && message.method.startsWith("ui/notifications/sandbox-")) return;
			inner.contentWindow?.postMessage(message, "*");
		} else if (event.source === inner.contentWindow) {
			if (event.origin !== OWN_ORIGIN) return;
			const message = event.data;
			// The proxy's own messages are not the app's to send.
			if (message && typeof message.method === "string" && message.method.startsWith("ui/notifications/sandbox-")) return;
			window.parent.postMessage(message, HOST_ORIGIN);
		}
	});

	window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, HOST_ORIGIN);
})();
