// Player settings. Any value can be overridden with a URL query parameter of the same name,
// e.g. index.html?videoLayerUrl=https://host/server/rest/services/Name/VideoServer/0&appId=abc123
window.PLAYER_CONFIG = {
  // Video Server video layer (layer 0 of the VideoServer service). This flight plays first.
  videoLayerUrl: 'https://gov-video.bd.esri.com/server/rest/services/Allentown_TestFlight/VideoServer/0',
  // More flights to put on the map at start: comma-separated video layer URLs, VideoServer URLs or
  // portal item ids/URLs. Flights added in the Flights panel are remembered in the browser as well.
  videoLayerUrls: '',
  // Video Server whose services directory the Flights panel browses. Empty = the server of videoLayerUrl.
  videoServerUrl: '',
  // ArcGIS Enterprise portal that the Video Server is federated with (where you sign in).
  portalUrl: 'https://government.bd.esri.com/portal',
  // Client ID of the OAuth 2.0 developer credentials created in that portal. Leave empty to use the
  // built-in username/password dialog instead (works only for built-in ArcGIS accounts, not single sign-on).
  appId: '7QIXf7LG89hmZmpN',
  // follow-both | follow-sensor | follow-frame | none
  followingMode: 'follow-both',
  // true: following only pans the map, so you can zoom in as close as you like while the video plays.
  // false: the video player also zooms the map out to fit the sensor and the frame center.
  followKeepsZoom: true,
  // Map scale used when the player is switched to Follow sensor (1:250 shows the ground right around the drone).
  sensorZoomScale: 1900,
  // Zoom levels allowed past the basemap's last level (about 1:70); each one halves the scale.
  extraZoomLevels: 4,
  autoplay: false,

  // Debris detection and review. The Debris tab appears when detectionsLayerUrl is set; set
  // debrisReview=false to hide it. Detections and confirmed debris are saved to ArcGIS Online.
  debrisReview: true,
  agolPortalUrl: 'https://snocoplanning.maps.arcgis.com',
  // OAuth client ID registered in that ArcGIS Online organization (redirect URI = oauth-callback.html).
  agolAppId: 'rr8o3WlElpicWdr1',
  // Review queue of computer-vision candidates (Drone Debris Detections).
  detectionsLayerUrl: 'https://services6.arcgis.com/wYBZOirwtHa54pP0/arcgis/rest/services/DroneDebrisDetections/FeatureServer/0',
  // Where confirmed debris goes: the Debris Assessments layer behind the Assess tab.
  assessmentsLayerUrl: 'https://services6.arcgis.com/wYBZOirwtHa54pP0/arcgis/rest/services/DebrisAssessments_0a7d5b7d/FeatureServer/0',
  incidentId: '2026 Olympia Windstorm',
  incidentName: '2026 Olympia Windstorm',
  // Open-vocabulary detector run in the browser (transformers.js), downloaded once and cached:
  // Xenova/owlv2-base-patch16-ensemble (accurate) or Xenova/owlvit-base-patch32 (fast, misses small objects).
  detectionModel: 'Xenova/owlv2-base-patch16-ensemble',
  // auto (WebGPU where available, else WASM), webgpu or wasm.
  detectionDevice: 'auto',
  // What the model looks for: comma-separated plain-language phrases.
  detectionQueries: 'a fallen tree, tree branches, a log, driftwood, a pile of debris, trash, a tire, construction debris, a damaged roof, a boat, a car',
  // Minimum model confidence (0-1). Empty = the model's default (OWLv2 0.15, OWL-ViT 0.05).
  detectionThreshold: '',
  // Candidates closer than this (metres) to an earlier one of the same flight and type are skipped.
  dedupeMeters: 12,
  // Seconds between frames when scanning a whole flight.
  scanInterval: 2
}
