/**
 * Copyright (c) 2006-2024, JGraph Holdings Ltd
 * Copyright (c) 2006-2024, draw.io AG
 */
// Overrides of global vars need to be pre-loaded
window.DRAWIO_PUBLIC_BUILD = true;
window.EXPORT_URL = null; // Replace with the URL of your export server to enable server-side PDF and image export, e.g. https://www.example.com/export. With null, export to PDF uses the print dialog
window.DRAWIO_BASE_URL = window.location.origin;
window.DRAWIO_VIEWER_URL = window.location.origin + '/js/viewer-static.min.js';
window.DRAWIO_LIGHTBOX_URL = window.location.origin;
window.DRAW_MATH_URL = 'math4/es5';
window.DRAWIO_CONFIG = { "defaultFonts": ["Helvetica", "Verdana"] };
urlParams['sync'] = 'manual';

if (urlParams['gapi'] == null) urlParams['gapi'] = '0';
if (urlParams['od'] == null) urlParams['od'] = '0';
if (urlParams['ms365'] == null) urlParams['ms365'] = '0';
if (urlParams['gl'] == null) urlParams['gl'] = '0';
urlParams['gh'] = '0';
urlParams['pwa'] = '0';
