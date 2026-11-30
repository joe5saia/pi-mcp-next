// Host page of one MCP App view. It only carries messages: between the sandbox frame (postMessage)
// and pi (server-sent events and POST). What a message means is decided in pi, not here.
(() => {
	const config = document.body.dataset;
	const token = new URLSearchParams(location.search).get("token") ?? "";
	const base = location.pathname.replace(/\/$/, "");
	const status = document.getElementById("status");
	const main = document.querySelector("main");
	const dark = matchMedia("(prefers-color-scheme: dark)");
	let frame;
	let closed = false;

	const post = (body) =>
		fetch(`${base}/message`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-pi-mcp-token": token },
			body: JSON.stringify(body),
		}).catch(() => {});

	const context = () => ({
		theme: dark.matches ? "dark" : "light",
		locale: navigator.language,
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		userAgent: navigator.userAgent,
		width: Math.floor(main.clientWidth - 32),
		viewportWidth: innerWidth,
		viewportHeight: innerHeight,
		touch: matchMedia("(pointer: coarse)").matches,
		hover: matchMedia("(hover: hover)").matches,
	});

	const close = (reason) => {
		closed = true;
		events.close();
		document.body.classList.add("closed");
		status.textContent = reason || "Closed";
		frame?.remove();
	};

	const events = new EventSource(`${base}/events?token=${encodeURIComponent(token)}`);
	let opened = false;
	events.onopen = () => {
		// pi starts a view over for every connection, so a reconnect needs a fresh frame too.
		if (opened) return location.reload();
		opened = true;
		status.textContent = "";
		frame = document.createElement("iframe");
		frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
		if (config.allow) frame.setAttribute("allow", config.allow);
		if (config.border === "true") frame.classList.add("bordered");
		frame.title = config.title ?? "MCP App";
		frame.src = config.sandbox;
		main.append(frame);
		post({ kind: "hello", context: context() });
	};
	events.onerror = () => {
		if (!closed) status.textContent = "Disconnected from pi";
	};
	events.onmessage = (event) => {
		const message = JSON.parse(event.data);
		if (message.kind === "rpc") frame?.contentWindow?.postMessage(message.message, config.sandboxOrigin);
		else if (message.kind === "resize") {
			if (typeof message.height === "number") frame.style.height = `${Math.min(Math.max(message.height, 40), 6000)}px`;
		} else if (message.kind === "mode") document.body.classList.toggle("fullscreen", message.mode === "fullscreen");
		else if (message.kind === "closed") close(message.reason);
	};

	addEventListener("message", (event) => {
		if (!frame || event.source !== frame.contentWindow || event.origin !== config.sandboxOrigin) return;
		post({ kind: "rpc", message: event.data });
	});
	const changed = () => post({ kind: "context", context: context() });
	dark.addEventListener("change", changed);
	let resizing;
	addEventListener("resize", () => {
		clearTimeout(resizing);
		resizing = setTimeout(changed, 200);
	});
})();
