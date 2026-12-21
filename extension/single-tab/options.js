const box = document.getElementById("routeGitHub");

chrome.storage.sync.get({ routeGitHub: true }).then(({ routeGitHub }) => {
  box.checked = routeGitHub;
});

box.addEventListener("change", () => {
  chrome.storage.sync.set({ routeGitHub: box.checked });
});
