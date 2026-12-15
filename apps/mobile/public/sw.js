// Service worker: shows approval requests pushed by the server and opens the approval screen.
self.addEventListener("push", (event) => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil(self.registration.showNotification(data.title || "Approval needed", {
    body: data.body || "Your agent wants to buy something.",
    icon: "/app/icon.svg", badge: "/app/icon.svg", tag: data.url, requireInteraction: true,
    data: { url: data.url || "/app/" },
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data.url;
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) if (c.url === url && "focus" in c) return c.focus();
    return clients.openWindow(url);
  }));
});
