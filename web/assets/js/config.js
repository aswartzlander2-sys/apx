// Antiplex: the app talks to the server it was loaded from. Nothing here is secret, and there
// are no third-party backends to configure: storage (this server's disk, or NextDimension) is set
// by the Owner in Admin → Storage.
window.NEXCHAT_CONFIG = {
  APP_NAME: 'Antiplex',
  SUPABASE_URL: location.origin,
  SUPABASE_ANON_KEY: 'antiplex',
  STORAGE_ENDPOINT: '',
  CLOUDGATE: { driveQuotaGB: 5, driveMaxFileGB: 5 },
  // TURN relays for calls on strict networks (optional): [{ urls: 'turn:host:3478', username, credential }]
  TURN_SERVERS: null,
};
