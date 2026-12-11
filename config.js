// Player settings. Any value can be overridden with a URL query parameter of the same name,
// e.g. index.html?videoLayerUrl=https://host/server/rest/services/Name/VideoServer/0&appId=abc123
window.PLAYER_CONFIG = {
  // Video Server video layer (layer 0 of the VideoServer service).
  videoLayerUrl: 'https://gov-video.bd.esri.com/server/rest/services/Allentown_TestFlight/VideoServer/0',
  // ArcGIS Enterprise portal that the Video Server is federated with (where you sign in).
  portalUrl: 'https://government.bd.esri.com/portal',
  // Client ID of the OAuth 2.0 developer credentials created in that portal. Leave empty to use the
  // built-in username/password dialog instead (works only for built-in ArcGIS accounts, not single sign-on).
  appId: '7QIXf7LG89hmZmpN',
  // follow-both | follow-sensor | follow-frame | none
  followingMode: 'follow-both',
  autoplay: false
}
