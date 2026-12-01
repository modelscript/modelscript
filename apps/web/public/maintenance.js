// SPDX-License-Identifier: AGPL-3.0-or-later

(function () {
  const checkBtn = document.getElementById("check-status-btn");
  const healthEndpoint = (checkBtn && checkBtn.getAttribute("data-health-endpoint")) || "/api/v1/instance/banner";

  async function checkNow() {
    const statusEl = document.getElementById("poll-status");
    if (statusEl) statusEl.textContent = "Checking server health…";
    try {
      const res = await fetch(healthEndpoint, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (data.instanceName) {
          const instEl = document.getElementById("inst-name");
          if (instEl) instEl.textContent = data.instanceName;
        }
        if (data.announcementBanner) {
          const descEl = document.getElementById("maint-desc");
          if (descEl) descEl.textContent = data.announcementBanner;
        }
        if (!data.maintenanceMode && data.maintenanceLevel !== "lockdown") {
          window.location.reload();
          return;
        }
        const apiStatusEl = document.getElementById("api-status");
        if (apiStatusEl) {
          apiStatusEl.textContent =
            data.maintenanceLevel === "lockdown" ? "Lockdown Maintenance" : "Read-Only Maintenance";
        }
      }
    } catch (_e) {
      // Server still restarting
    }
    if (statusEl) {
      statusEl.textContent = "Last checked at " + new Date().toLocaleTimeString() + " — Retrying in 10s…";
    }
  }

  if (checkBtn) {
    checkBtn.addEventListener("click", checkNow);
  }
  setInterval(checkNow, 10000);
  checkNow();
})();
