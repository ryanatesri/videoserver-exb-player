# Video Server player for Experience Builder

A static page that plays an ArcGIS Video Server video layer next to a map with telemetry (frame outline, line of sight, sensor location and trail), built with ArcGIS Maps SDK for JavaScript 5.2 map components. ArcGIS Online Experience Builder shows it through the Embed widget.

- Page: https://ryanatesri.github.io/videoserver-exb-player/
- Settings: `config.js`. Every value can be overridden with a URL query parameter, e.g. `?videoLayerUrl=https://host/server/rest/services/Name/VideoServer/0`.
- Sign-in: users sign in to the Enterprise portal the Video Server is federated with. Set `appId` to the Client ID of OAuth 2.0 developer credentials in that portal (redirect URL `https://ryanatesri.github.io/videoserver-exb-player/oauth-callback.html`) for single sign-on accounts.

Source of truth: `agol/player` in the VideoServer_ExB project.
