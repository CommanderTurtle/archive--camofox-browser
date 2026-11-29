/**
 * Canonical tool contracts for the camofox-browser REST API.
 *
 * Single source of truth shared by two hosts that expose the same tool set:
 *   - mcp/server.mjs   (stdio MCP server for Claude Code, Codex, agy, Cursor, opencode)
 *   - plugin.ts        (OpenClaw plugin)
 *
 * Importing this module from both hosts means tool names, JSON-Schema
 * parameters, REST routes, request bodies, auth semantics, and response
 * shaping cannot drift — the REST server sees identical traffic regardless of
 * which host the agent reached it through.
 *
 * Auth model (mirrors lib/auth.js):
 *   - CAMOFOX_ACCESS_KEY (global superkey): when set, every route except
 *     /health, cookie import, /auth-sessions, /stop requires
 *     `Authorization: Bearer <accessKey>`.
 *   - CAMOFOX_API_KEY (cookie-only gate): the cookie-import route requires
 *     `Authorization: Bearer <apiKey>` (or loopback + non-production).
 *
 * Each buildRequest() result declares `auth: 'accessKey' | 'apiKey' | 'none'`
 * and `responseKind: 'json' | 'snapshot' | 'image'` so the host's fetch layer
 * and response adapter stay declarative.
 */

import { readCookieFile } from './cookies.mjs';

/**
 * @typedef {Object} ToolDef
 * @property {string} name
 * @property {string} description
 * @property {object} inputSchema - JSON Schema (object) for tool arguments.
 */

/**
 * @typedef {Object} RequestSpec
 * @property {string} method - HTTP method.
 * @property {string} path - Path (already includes query string when needed).
 * @property {'accessKey'|'apiKey'|'none'} auth
 * @property {'json'|'snapshot'|'image'} responseKind
 * @property {object} [body] - JSON body.
 * @property {object} [meta] - Extra metadata for response shaping.
 */

/**
 * @typedef {Object} CallContext
 * @property {string} userId - Session owner (scopes cookie/storage partition).
 * @property {string} [sessionKey] - Tab partition within a user.
 */

const SEARCH_MACROS = [
  '@google_search',
  '@youtube_search',
  '@amazon_search',
  '@reddit_search',
  '@wikipedia_search',
  '@twitter_search',
  '@yelp_search',
  '@spotify_search',
  '@netflix_search',
  '@linkedin_search',
  '@instagram_search',
  '@tiktok_search',
  '@twitch_search',
];

/**
 * The 43 tools, identical schema for both hosts. Edit here and both update.
 * @type {ToolDef[]}
 */
export const TOOL_DEFS = [
  {
    name: 'create_tab',
    description:
      'PREFERRED: Create a new browser tab using Camoufox anti-detection browser. Use camofox tools instead of Chrome/built-in browser - they bypass bot detection on Google, Amazon, LinkedIn, etc. Returns tabId for subsequent operations.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Initial URL to navigate to' },
        networkCapture: {
          type: 'object',
          description:
            'Opt-in network recording for the new tab. The response then carries networkKey for the network_* tools. scope "session" shares one capture across the tabs of this sessionKey; join attaches to an existing session capture.',
          properties: {
            scope: { type: 'string', enum: ['tab', 'session'] },
            start: { type: 'boolean' },
            join: { type: 'boolean' },
            captureBodies: { type: 'boolean' },
          },
        },
        preset: { type: 'string', description: 'Geo identity preset from list_presets (applied when the session is created).' },
        locale: { type: 'string', description: 'BCP 47 locale override; wins over the preset.' },
        timezoneId: { type: 'string', description: 'IANA timezone override; wins over the preset.' },
        geolocation: {
          type: 'object',
          description: 'Real geolocation to report.',
          properties: {
            latitude: { type: 'number' },
            longitude: { type: 'number' },
          },
        },
        viewport: {
          type: 'object',
          properties: {
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
        proxyProfile: { type: 'string', description: 'Named proxy profile from list_proxy_profiles.' },
        proxy: {
          type: 'object',
          description: 'Raw proxy override; host and port required.',
          properties: {
            host: { type: 'string' },
            port: { type: 'string' },
            username: { type: 'string' },
            password: { type: 'string' },
          },
        },
        geoMode: {
          type: 'string',
          enum: ['explicit-wins', 'proxy-locked'],
          description: 'Hybrid geo/proxy mode: explicit-wins (default) keeps explicit locale/timezone/geolocation above proxy-profile defaults; proxy-locked takes them from the proxy profile.',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'snapshot',
    description:
      'Get accessibility snapshot of a Camoufox page with element refs (e1, e2, etc.) for interaction, plus a visual screenshot. ' +
      'Large pages are truncated with pagination links preserved at the bottom. ' +
      'If the response includes hasMore=true and nextOffset, call again with that offset to see more content.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        offset: {
          type: 'number',
          description: 'Character offset for paginated snapshots. Use nextOffset from a previous truncated response.',
        },
        annotateScreenshot: {
          type: 'boolean',
          description: 'Include screenshotAnnotations: per-ref bounding boxes aligned with the screenshot pixel space, for coordinate clicking (default false).',
        },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'click',
    description:
      'Click an element in a Camoufox tab by ref (e.g., e1), CSS selector, or exact {x, y} coordinates. ' +
      'Coordinates pair with the screenshotAnnotations from snapshot. ' +
      'Optionally pass expected_role and/or expected_accessible_name to assert the target is still the element you expected before the click lands.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        ref: { type: 'string', description: 'Element ref from snapshot (e.g., e1)' },
        selector: { type: 'string', description: 'CSS selector (alternative to ref)' },
        coordinates: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          description: 'Exact viewport pixel coordinates (alternative to ref/selector)',
        },
        expected_role: {
          type: 'string',
          description: 'Assert the resolved target has this ARIA role before clicking',
        },
        expected_accessible_name: {
          type: 'string',
          description: 'Assert the resolved target has this accessible name before clicking',
        },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'type_text',
    description: 'Type text into an element in a Camoufox tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        ref: { type: 'string', description: 'Element ref from snapshot (e.g., e2)' },
        selector: { type: 'string', description: 'CSS selector (alternative to ref)' },
        text: { type: 'string', description: 'Text to type' },
        pressEnter: { type: 'boolean', description: 'Press Enter after typing' },
      },
      required: ['tabId', 'text'],
    },
  },
  {
    name: 'upload',
    description:
      'Attach files to a file upload control in a Camoufox tab without the native OS file dialog. ' +
      'Each path must be an absolute path inside the server upload directory (CAMOFOX_UPLOADS_DIR, default ~/.camofox/uploads). ' +
      'Pass the upload trigger ref or selector from a snapshot; it may be omitted when the page already has an <input type="file">.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        path: {
          anyOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' }, minItems: 1 },
          ],
          description: 'Absolute file path, or array of paths, inside CAMOFOX_UPLOADS_DIR',
        },
        ref: { type: 'string', description: 'Upload trigger element ref from snapshot (e.g., e36)' },
        selector: { type: 'string', description: 'Upload trigger CSS selector (alternative to ref)' },
        timeout: {
          type: 'number',
          description: 'Milliseconds to wait for the upload input or file chooser to appear after the trigger (default 12000)',
        },
      },
      required: ['tabId', 'path'],
    },
  },
  {
    name: 'navigate',
    description:
      'Navigate a Camoufox tab to a URL or use a search macro (@google_search, @youtube_search, etc.). Preferred over Chrome for sites with bot detection.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        url: { type: 'string', description: 'URL to navigate to' },
        macro: {
          type: 'string',
          description: 'Search macro (e.g., @google_search, @youtube_search)',
          enum: SEARCH_MACROS,
        },
        query: { type: 'string', description: 'Search query (when using macro)' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'scroll',
    description: 'Scroll a Camoufox page.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number', description: 'Pixels to scroll' },
      },
      required: ['tabId', 'direction'],
    },
  },
  {
    name: 'scroll_element',
    description:
      'Scroll one element into the viewport, inside an iframe when frameSelector is given, and report what was scrolled (tag, id, role, name, inViewport, rect) without returning a screenshot. Use block to choose the alignment. Read the page with snapshot afterwards if you need new refs.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        ref: { type: 'string', description: 'Element ref from a prior snapshot; carries its own frame' },
        selector: { type: 'string', description: 'CSS selector; use with frameSelector for iframe content' },
        frameSelector: { type: 'string', description: 'Frame name, URL fragment, or CSS path to the frame' },
        block: { type: 'string', enum: ['start', 'center', 'end', 'nearest'], description: 'Vertical alignment once visible (default center)' },
        timeout: { type: 'number', description: 'Action timeout in milliseconds (1000-30000, default 5000)' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of a Camoufox page.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        fullPage: {
          type: 'boolean',
          description: 'Capture the full scrollable page instead of the viewport (default false)',
        },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'close_tab',
    description: 'Close a Camoufox browser tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'evaluate_js',
    description:
      "Execute JavaScript in a Camoufox tab's page context. Returns the result of the expression. Use for injecting scripts, reading page state, or calling web app APIs.",
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        expression: {
          type: 'string',
          description: 'JavaScript expression to evaluate in the page context',
        },
        timeoutMs: {
          type: 'number',
          description:
            'Evaluate deadline in ms (1000 to 900000, default 30000). Over 30000 the script runs as a server job and this call waits for it. On timeout the tab is kept.',
        },
      },
      required: ['tabId', 'expression'],
    },
  },
  {
    name: 'list_tabs',
    description: 'List all open Camofox tabs for the current session.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'activate',
    description: 'Bring a Camoufox tab to the front (focus/activate it).',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab identifier' } },
      required: ['tabId'],
    },
  },
  {
    name: 'ax',
    description:
      'Get the raw accessibility tree of a Camoufox page (unfiltered, no element refs). Use snapshot for interaction; use this to inspect the full ARIA structure.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab identifier' } },
      required: ['tabId'],
    },
  },
  {
    name: 'actionables',
    description:
      'List the clickable and fillable elements on a Camoufox page as candidate interaction targets, each with its ref.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        limit: { type: 'number', description: 'Maximum candidates to return (default 200)' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'table_rows',
    description:
      'Read one page of rows from a table on a Camoufox page. Table ids come from snapshot (table.id or positional table-N). Use offset/limit to page through large tables.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        tableId: { type: 'string', description: 'Table id from a snapshot (e.g., table-0)' },
        offset: { type: 'number', description: 'Row offset to start from (default 0)' },
        limit: { type: 'number', description: 'Maximum rows to return' },
      },
      required: ['tabId', 'tableId'],
    },
  },
  {
    name: 'mouse_wheel',
    description:
      'Send a mouse wheel scroll over a specific element (by ref) or coordinate in a Camoufox tab. Unlike scroll (which scrolls the page), this wheels over nested scrollable containers and hover menus.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        ref: { type: 'string', description: 'Element ref to wheel over (from snapshot)' },
        x: { type: 'number', description: 'X coordinate to wheel over (with y; alternative to ref)' },
        y: { type: 'number', description: 'Y coordinate to wheel over (with x; alternative to ref)' },
        deltaX: { type: 'number', description: 'Horizontal wheel delta' },
        deltaY: { type: 'number', description: 'Vertical wheel delta' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'drag',
    description:
      'Perform a trusted press-move-release mouse drag between two coordinates in a Camoufox tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        start: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          description: 'Start point',
        },
        end: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          description: 'End point',
        },
        steps: { type: 'number', description: 'Intermediate move steps (default 20)' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left)' },
      },
      required: ['tabId', 'start', 'end'],
    },
  },
  {
    name: 'init_script',
    description:
      'Register a script that runs in the page context before every subsequent navigation in a Camoufox tab. Use to install fetch/XHR hooks that must catch the first request after a reload. Scripts accumulate and are dropped when the tab closes. Runs arbitrary JS, like evaluate_js.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        script: { type: 'string', description: 'JavaScript source to run before each navigation' },
      },
      required: ['tabId', 'script'],
    },
  },
  {
    name: 'export_storage_state',
    description:
      'Export the current session cookies and storage state (Playwright storageState format) for the current user.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'import_local_storage',
    description:
      'Seed localStorage for one or more HTTP(S) origins in the current session. Each origin entry has { origin, localStorage: [{ name, value }] }.',
    inputSchema: {
      type: 'object',
      properties: {
        origins: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              origin: { type: 'string', description: 'HTTP or HTTPS origin, e.g. https://example.com' },
              localStorage: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { name: { type: 'string' }, value: { type: 'string' } },
                  required: ['name', 'value'],
                },
              },
            },
            required: ['origin', 'localStorage'],
          },
        },
      },
      required: ['origins'],
    },
  },
  {
    name: 'go_back',
    description: 'Go back one entry in a Camoufox tab\'s history.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab identifier' } },
      required: ['tabId'],
    },
  },
  {
    name: 'go_forward',
    description: 'Go forward one entry in a Camoufox tab\'s history.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab identifier' } },
      required: ['tabId'],
    },
  },
  {
    name: 'refresh',
    description: 'Reload the current page in a Camoufox tab.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab identifier' } },
      required: ['tabId'],
    },
  },
  {
    name: 'resolve_blobs',
    description:
      'Fetch blob: URLs from inside the page and return them as base64 data: URLs (a blob: URL only exists in its own document, so Node cannot fetch it). Pass blobUrls from a snapshot or actionables list, or omit them to scan the page for its own blob: URLs. Blobs that are too big or push the total over budget come back rejected with a reason. Blob URLs expire, so resolve them right after the read that found them.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        blobUrls: {
          type: 'array',
          items: { type: 'string' },
          description: 'blob: URLs to inline; the page is scanned when omitted',
        },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'press_key',
    description:
      'Press a single keyboard key in a Camoufox tab (e.g., Enter, Escape, Tab, ArrowDown). Use type_text to enter text.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        key: { type: 'string', description: 'Key name, e.g. Enter, Escape, Tab, ArrowDown' },
      },
      required: ['tabId', 'key'],
    },
  },
  {
    name: 'select',
    description:
      'Choose an option in a native <select> dropdown in a Camoufox tab, by ref or CSS selector. The option is matched by value or visible label.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        ref: { type: 'string', description: 'Select element ref from snapshot' },
        selector: { type: 'string', description: 'CSS selector (alternative to ref)' },
        option: { type: 'string', description: 'Option value or visible label to select' },
      },
      required: ['tabId', 'option'],
    },
  },
  {
    name: 'viewport',
    description: 'Set the viewport (window) size of a Camoufox tab in pixels.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        width: { type: 'number', description: 'Viewport width in pixels' },
        height: { type: 'number', description: 'Viewport height in pixels' },
      },
      required: ['tabId', 'width', 'height'],
    },
  },
  {
    name: 'wait_for',
    description:
      'Wait for a Camoufox page to settle before continuing: up to timeout ms, optionally until the network is idle, optionally dismissing a consent dialog.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        timeout: { type: 'number', description: 'Maximum milliseconds to wait (default 10000)' },
        waitForNetwork: { type: 'boolean', description: 'Wait for network idle (default true)' },
        dismissConsent: { type: 'boolean', description: 'Attempt to dismiss a cookie/consent dialog (default false)' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'extract_structured',
    description:
      'Extract structured data from a Camoufox page using a JSON Schema describing the fields to pull out. Returns data matching the schema.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        schema: { type: 'object', description: 'JSON Schema describing the data to extract' },
      },
      required: ['tabId', 'schema'],
    },
  },
  {
    name: 'get_links',
    description: 'List the links on a Camoufox page, with pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        limit: { type: 'number', description: 'Maximum links to return (default 50)' },
        offset: { type: 'number', description: 'Offset to start from (default 0)' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'images',
    description:
      'List assets on a Camoufox page. Defaults to <img> elements; kind selects media (<video>/<audio>), font, stylesheet, script, xhr, fetch or other (those come from the resource timing buffer). Optionally inline the bytes (base64) up to a byte cap. The result key is `images` for every kind.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        kind: {
          type: 'string',
          enum: ['image', 'media', 'font', 'stylesheet', 'script', 'xhr', 'fetch', 'other'],
          description: 'Asset class to list (default image)',
        },
        limit: { type: 'number', description: 'Maximum assets to return (default 8 for image/media, 25 otherwise; max 100)' },
        includeData: { type: 'boolean', description: 'Inline base64 asset bytes (default false)' },
        maxBytes: { type: 'number', description: 'Per-asset byte cap when includeData is true' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'import_cookies',
    description:
      'Import cookies into the current Camoufox session (Netscape cookie file). Use to authenticate to sites like LinkedIn without interactive login. Requires CAMOFOX_API_KEY on the REST server.',
    inputSchema: {
      type: 'object',
      properties: {
        cookiesPath: {
          type: 'string',
          description: 'Relative path to a Netscape-format cookies.txt file within the server cookies directory',
        },
        domainSuffix: {
          type: 'string',
          description: 'Only import cookies whose domain ends with this suffix',
        },
      },
      required: ['cookiesPath'],
    },
  },
  {
    name: 'network_capabilities',
    description:
      'Report whether this Camofox server records network traffic, exports HAR 1.2, and has response-body capture / interception enabled. Call before relying on the other network_* tools.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'network_capture_start',
    description:
      'Resume recording on a paused network capture. The capture itself is requested when creating a tab (networkCapture option of create_tab), which returns the networkKey.',
    inputSchema: {
      type: 'object',
      properties: {
        networkKey: { type: 'string', description: 'Private capture key returned by create_tab.' },
      },
      required: ['networkKey'],
    },
  },
  {
    name: 'network_capture_stop',
    description:
      'Stop recording on a network capture. Recorded requests stay readable (network_list_requests, network_export_har) for a few more minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        networkKey: { type: 'string', description: 'Private capture key returned by create_tab.' },
      },
      required: ['networkKey'],
    },
  },
  {
    name: 'network_list_requests',
    description:
      'List one page of a tab/session network capture: method, sanitized URL (origin+path, never query or credentials), resource type, status, duration, size and failure code. Paginate with nextCursor.',
    inputSchema: {
      type: 'object',
      properties: {
        networkKey: { type: 'string', description: 'Private capture key returned by create_tab.' },
        after: { type: 'number', description: 'Cursor from a previous page (request ids greater than this).' },
        limit: { type: 'number', description: 'Records per page, 1-50 (default 25).' },
      },
      required: ['networkKey'],
    },
  },
  {
    name: 'network_get_response',
    description:
      'Inspect one recorded network request from a capture. Set includeBody to read the captured response body when it was small, textual and body capture is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        networkKey: { type: 'string', description: 'Private capture key returned by create_tab.' },
        id: { type: 'number', description: 'Request id from network_list_requests.' },
        includeBody: { type: 'boolean', description: 'Include the captured response body when available (default false).' },
      },
      required: ['networkKey', 'id'],
    },
  },
  {
    name: 'network_export_har',
    description:
      'Export a network capture as a HAR 1.2 log (sanitized entries plus a _camofox extension carrying the tab id, request id and failure code).',
    inputSchema: {
      type: 'object',
      properties: {
        networkKey: { type: 'string', description: 'Private capture key returned by create_tab.' },
      },
      required: ['networkKey'],
    },
  },
  {
    name: 'network_intercept',
    description:
      'Replace opt-in fetch/XHR interception rules on an active tab capture (needs CAMOFOX_NETWORK_INTERCEPTION=true): abort a request, or fulfill it with a mocked JSON/text response. Navigations and documents are never intercepted. Send rules: [] to clear. Camofox builds without Playwright route interception answer 501 — check network_capabilities first.',
    inputSchema: {
      type: 'object',
      properties: {
        networkKey: { type: 'string', description: 'Private capture key returned by create_tab.' },
        rules: {
          type: 'array',
          maxItems: 4,
          description: 'Up to four exact method+URL rules.',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'Absolute http(s) URL, no credentials or fragment.' },
              method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
              action: { type: 'string', enum: ['abort', 'fulfill'] },
              body: { type: 'string', description: 'Mock body for action=fulfill (max 16 KB).' },
              status: { type: 'number', description: 'Mock status for action=fulfill.' },
              contentType: { type: 'string', enum: ['application/json', 'text/plain'] },
            },
            required: ['url', 'method', 'action'],
          },
        },
      },
      required: ['networkKey', 'rules'],
    },
  },
  {
    name: 'get_console',
    description:
      'Read a tab\'s buffered console output (newest last), optionally filtered by message type. Use after navigate/click to see what a page said instead of screenshotting.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        type: { type: 'string', description: 'Filter by console type, e.g. "error", "warning", "log".' },
        limit: { type: 'number', description: 'Most recent N messages (default 100).' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'get_page_errors',
    description:
      'Read a tab\'s buffered page errors: uncaught exceptions and console errors, deduplicated, newest last. The cheap "did the page break" check.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
        limit: { type: 'number', description: 'Most recent N errors (default 100).' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'clear_console',
    description: 'Clear a tab\'s buffered console messages and page errors, so the next read only shows new output.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab identifier' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'list_presets',
    description:
      'List the geo identity presets (locale, timezone, coordinates) this server offers. Pass one as `preset` on create_tab when the session is created.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_proxy_profiles',
    description:
      'List the named proxy profiles available as a create_tab `proxyProfile`, and whether a server-wide proxy is configured. Credentials are never returned.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'hover',
    description:
      'Hover over an element to open a tooltip, dropdown or hover state. Use `ref` from a snapshot, or `selector` when the snapshot does not address the element (custom widgets).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab id from create_tab.' },
        ref: { type: 'string', description: 'Snapshot element ref (e.g. `e12`).' },
        selector: { type: 'string', description: 'CSS selector when no ref addresses the element.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'server_status',
    description:
      'Report the REST server itself: whether its browser is running, active tabs and sessions, memory, and whether it is recovering. Call before blaming a tab when a session behaves oddly.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_stats',
    description:
      'Report one tab\'s activity: current URL, session key, visited URLs, tool calls, downloads and idle time. Use to tell a live tab from a stale one before re-navigating.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab id to report on.' } },
      required: ['tabId'],
    },
  },
  {
    name: 'close_session',
    description:
      'Close the whole session: every tab in the profile, its downloads and its route locks. The browser profile and its stored cookies stay on the server, so a later create_tab is still logged in. Use instead of closing tabs one by one.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'batch_click',
    description:
      'Click several elements in order in one call. Each click is independent: a failure is recorded and the remaining clicks still run. Use for checkbox grids, multi-select lists and filter trails.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab to click in.' },
        clicks: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: 'Snapshot element ref.' },
              selector: { type: 'string', description: 'CSS selector when no ref applies.' },
            },
          },
          description: 'Up to 10 targets, clicked in order. Each needs `ref` or `selector`.',
        },
        delayMs: { type: 'number', description: 'Pause between clicks (default 200).' },
      },
      required: ['tabId', 'clicks'],
    },
  },
  {
    name: 'fill_form',
    description:
      'Type into several fields in one call, optionally clicking a submit control when every field landed. Stops at the first field that refuses the text, so a wrong form guess does not cascade.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab holding the form.' },
        fields: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: 'Snapshot element ref.' },
              selector: { type: 'string', description: 'CSS selector when no ref applies.' },
              text: { type: 'string', description: 'Text to type into this field.' },
            },
            required: ['text'],
          },
          description: 'Up to 20 fields, typed in order.',
        },
        submit: {
          type: 'object',
          properties: {
            ref: { type: 'string' },
            selector: { type: 'string' },
          },
          description: 'Optional control to click after all fields succeeded.',
        },
      },
      required: ['tabId', 'fields'],
    },
  },
  {
    name: 'type_and_submit',
    description:
      'Type into one field and press a key (default `Enter`) — the shape of a search box or a single-field login.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        ref: { type: 'string', description: 'Snapshot element ref.' },
        selector: { type: 'string', description: 'CSS selector when no ref applies.' },
        text: { type: 'string', description: 'Text to type.' },
        key: { type: 'string', description: 'Key to press afterwards (default `Enter`).' },
      },
      required: ['tabId', 'text'],
    },
  },
  {
    name: 'navigate_and_snapshot',
    description:
      'Navigate and come back with the page already read: navigate, wait for the page to settle, optionally poll for a string, then return the accessibility snapshot. Saves the extra round trip a navigate + snapshot pair costs.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        url: { type: 'string', description: 'URL to open (or use `macro` + `query`).' },
        macro: { type: 'string', enum: SEARCH_MACROS, description: 'Search macro instead of a URL.' },
        query: { type: 'string', description: 'Query for the macro.' },
        waitForText: { type: 'string', description: 'Optional text that must appear before the snapshot is taken.' },
        caseSensitive: { type: 'boolean', description: 'Match `waitForText` case-sensitively (default false).' },
        timeout: { type: 'number', description: 'Settle deadline in ms (default 10000).' },
        offset: { type: 'number', description: 'Character offset into the snapshot text.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'scroll_and_snapshot',
    description:
      'Scroll, let lazy content settle, then return the snapshot — for infinite feeds and modal transcripts where one page of refs is never enough.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number', description: 'Pixels to scroll (default 500).' },
        waitMs: { type: 'number', description: 'Settle pause before the snapshot (default 500).' },
        offset: { type: 'number', description: 'Character offset into the snapshot text.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'web_search',
    description:
      'Run a search and return the results page already read. Uses the server-side search macro for the engine, so engine-specific redirects and consent pages are handled by the browser.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        engine: {
          type: 'string',
          enum: [...SEARCH_MACROS.map((macro) => macro.slice(1).replace(/_search$/, '')), 'custom'],
          description: 'Search engine, or `custom` with an explicit `url`.',
        },
        query: { type: 'string', description: 'Search query (required unless engine is `custom`).' },
        url: { type: 'string', description: 'Explicit URL when `engine` is `custom`.' },
        timeout: { type: 'number', description: 'Settle deadline in ms (default 10000).' },
      },
      required: ['tabId', 'engine'],
    },
  },
  {
    name: 'wait_for_text',
    description:
      'Poll the page until a string appears in its visible text, then return. Prefer this over a fixed sleep on pages that render late; it fails with a clear error instead of returning an empty snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        text: { type: 'string', description: 'String to wait for (case-insensitive by default).' },
        caseSensitive: { type: 'boolean', description: 'Match case exactly.' },
        timeout: { type: 'number', description: 'Deadline in ms (default 10000).' },
      },
      required: ['tabId', 'text'],
    },
  },
  {
    name: 'wait_for_selector',
    description:
      'Poll the page until a CSS selector matches, then return. For single-page apps and injected widgets that a snapshot taken too early would miss.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        selector: { type: 'string', description: 'CSS selector that must match.' },
        timeout: { type: 'number', description: 'Deadline in ms (default 10000).' },
      },
      required: ['tabId', 'selector'],
    },
  },
];

// Optional per-call profile, so one host can reach tabs opened under another userId.
for (const def of TOOL_DEFS) {
  Object.assign(def.inputSchema.properties, {
    userId: { type: 'string', description: "Camofox profile that owns the tab (default: this host's userId; others must be listed in CAMOFOX_MCP_USER_IDS)" },
    sessionKey: { type: 'string', description: "Tab group within the profile, used when creating a tab (default: this host's sessionKey)" },
  });
}

/** Quick name → def lookup. */
export const TOOL_BY_NAME = Object.fromEntries(TOOL_DEFS.map((t) => [t.name, t]));

/** Tool names in canonical order. */
export const TOOL_NAMES = TOOL_DEFS.map((t) => t.name);

/**
 * Strip the routing key (tabId) from args, returning the REST body fields.
 * @param {Record<string, unknown>} args
 * @param {string} [dropKey]
 * @returns {Record<string, unknown>}
 */
function without(args, dropKey = 'tabId') {
  const { [dropKey]: _omit, ...rest } = args;
  return rest;
}

/** Copy only the present optional fields of a tool call into a REST body. */
function optionalTabFields(args, keys) {
  const out = {};
  for (const key of keys) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

/** userId + the private network capture key, the auth pair every /network route needs. */
function networkParams(userId, args) {
  const params = new URLSearchParams({ userId });
  if (args.networkKey) params.set('networkKey', String(args.networkKey));
  return params;
}

/**
 * Build a REST request spec for a tool. Pure / synchronous — except cookie
 * import, which needs async file parsing; use buildCookieRequest() for that.
 *
 * @param {string} name - Tool name.
 * @param {Record<string, unknown>} args - Tool arguments.
 * @param {CallContext} ctx - { userId, sessionKey }.
 * @returns {RequestSpec}
 * @throws {Error} if the tool is unknown.
 */
export function buildRequest(name, args, ctx) {
  const userId = ctx.userId;
  const sessionKey = ctx.sessionKey;
  switch (name) {
    case 'create_tab':
      return {
        method: 'POST',
        path: '/tabs',
        auth: 'accessKey',
        responseKind: 'json',
        body: {
          url: args.url,
          userId,
          sessionKey,
          ...optionalTabFields(args, ['networkCapture', 'preset', 'locale', 'timezoneId',
            'geolocation', 'viewport', 'proxyProfile', 'proxy', 'geoMode']),
        },
      };
    case 'network_capabilities':
      return {
        method: 'GET',
        path: `/network/capabilities?${new URLSearchParams({ userId })}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'network_capture_start':
    case 'network_capture_stop':
      return {
        method: 'POST',
        path: `/network/capture/${name === 'network_capture_start' ? 'start' : 'stop'}?${networkParams(userId, args)}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'network_list_requests': {
      const params = networkParams(userId, args);
      if (args.after != null && args.after !== '') params.set('after', String(args.after));
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      return {
        method: 'GET',
        path: `/network/requests?${params}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    }
    case 'network_get_response': {
      const params = networkParams(userId, args);
      if (args.includeBody === true || args.includeBody === 'true') params.set('includeBody', 'true');
      return {
        method: 'GET',
        path: `/network/requests/${encodeURIComponent(args.id)}?${params}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    }
    case 'network_export_har':
      return {
        method: 'GET',
        path: `/network/har?${networkParams(userId, args)}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'network_intercept':
      return {
        method: 'PUT',
        path: `/network/intercept?${networkParams(userId, args)}`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { rules: Array.isArray(args.rules) ? args.rules : [] },
      };
    case 'get_console': {
      const params = new URLSearchParams({ userId });
      if (args.type) params.set('type', String(args.type));
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      return {
        method: 'GET',
        path: `/tabs/${encodeURIComponent(args.tabId)}/console?${params}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    }
    case 'get_page_errors': {
      const params = new URLSearchParams({ userId });
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      return {
        method: 'GET',
        path: `/tabs/${encodeURIComponent(args.tabId)}/errors?${params}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    }
    case 'clear_console':
      return {
        method: 'POST',
        path: `/tabs/${encodeURIComponent(args.tabId)}/console/clear`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId },
      };
    case 'list_presets':
      return {
        method: 'GET',
        path: '/presets',
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'list_proxy_profiles':
      return {
        method: 'GET',
        path: '/proxy-profiles',
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'hover':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/hover`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, ...optionalTabFields(args, ['ref', 'selector']) },
      };
    case 'server_status':
      // /health is the route the auth model leaves open, so no bearer is sent.
      return { method: 'GET', path: '/health', auth: 'none', responseKind: 'json' };
    case 'get_stats':
      return {
        method: 'GET',
        path: `/tabs/${args.tabId}/stats?${new URLSearchParams({ userId })}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'close_session':
      return { method: 'DELETE', path: `/sessions/${userId}`, auth: 'accessKey', responseKind: 'json' };
    // Composites declare their first REST call here so the OpenAPI docs and the
    // HTTP↔tool parity gate still see a real route; runTool() drives the rest.
    case 'batch_click': {
      const first = (Array.isArray(args.clicks) ? args.clicks[0] : null) ?? {};
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/click`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, ...(first.ref ? { ref: first.ref } : { selector: first.selector ?? '' }) },
      };
    }
    case 'fill_form': {
      const first = (Array.isArray(args.fields) ? args.fields[0] : null) ?? {};
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/type`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, ref: first.ref, selector: first.selector, text: first.text ?? '' },
      };
    }
    case 'type_and_submit':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/type`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, ref: args.ref, selector: args.selector, text: args.text ?? '' },
      };
    case 'navigate_and_snapshot':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/navigate`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, ...(args.macro ? { macro: args.macro, query: args.query } : { url: args.url }) },
      };
    case 'web_search':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/navigate`,
        auth: 'accessKey',
        responseKind: 'json',
        body:
          args.engine === 'custom'
            ? { userId, url: args.url }
            : { userId, macro: `@${args.engine}_search`, query: args.query },
      };
    case 'scroll_and_snapshot':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/scroll`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, direction: args.direction ?? 'down', amount: args.amount ?? 500 },
      };
    case 'wait_for_text':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/evaluate`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, expression: textProbe(args.text, args.caseSensitive) },
      };
    case 'wait_for_selector':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/evaluate`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, expression: selectorProbe(args.selector) },
      };
    case 'snapshot': {
      const params = new URLSearchParams({ userId, includeScreenshot: 'true' });
      if (args.offset != null && args.offset !== '') params.set('offset', String(args.offset));
      if (args.annotateScreenshot === true || args.annotateScreenshot === 'true') params.set('annotateScreenshot', 'true');
      return {
        method: 'GET',
        path: `/tabs/${args.tabId}/snapshot?${params}`,
        auth: 'accessKey',
        responseKind: 'snapshot',
      };
    }
    case 'click':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/click`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'type_text':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/type`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'navigate':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/navigate`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'scroll':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/scroll`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'scroll_element':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/scroll/element`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'upload':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/upload`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'screenshot': {
      const params = new URLSearchParams({ userId });
      if (args.fullPage === true || args.fullPage === 'true') params.set('fullPage', 'true');
      return {
        method: 'GET',
        path: `/tabs/${args.tabId}/screenshot?${params}`,
        auth: 'accessKey',
        responseKind: 'image',
      };
    }
    case 'close_tab':
      return {
        method: 'DELETE',
        path: `/tabs/${args.tabId}?${new URLSearchParams({ userId })}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'evaluate_js':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/evaluate`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, expression: args.expression, ...(args.timeoutMs != null ? { timeoutMs: args.timeoutMs } : {}) },
      };
    case 'activate':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/activate`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId },
      };
    case 'ax':
      return {
        method: 'GET',
        path: `/tabs/${args.tabId}/ax?${new URLSearchParams({ userId })}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'actionables': {
      const params = new URLSearchParams({ userId });
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      return {
        method: 'GET',
        path: `/tabs/${args.tabId}/actionables?${params}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    }
    case 'table_rows': {
      const params = new URLSearchParams({ userId });
      if (args.offset != null && args.offset !== '') params.set('offset', String(args.offset));
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      return {
        method: 'GET',
        path: `/tabs/${args.tabId}/tables/${encodeURIComponent(args.tableId)}/rows?${params}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    }
    case 'mouse_wheel':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/mouse-wheel`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'drag':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/drag`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { ...without(args), userId },
      };
    case 'init_script':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/init-script`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, script: args.script },
      };
    case 'export_storage_state':
      return {
        method: 'GET',
        path: `/sessions/${encodeURIComponent(userId)}/storage_state`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'import_local_storage':
      return {
        method: 'POST',
        path: `/sessions/${encodeURIComponent(userId)}/local-storage`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { origins: args.origins },
      };
    case 'go_back':
      return { method: 'POST', path: `/tabs/${args.tabId}/back`, auth: 'accessKey', responseKind: 'json', body: { userId } };
    case 'go_forward':
      return { method: 'POST', path: `/tabs/${args.tabId}/forward`, auth: 'accessKey', responseKind: 'json', body: { userId } };
    case 'refresh':
      return { method: 'POST', path: `/tabs/${args.tabId}/refresh`, auth: 'accessKey', responseKind: 'json', body: { userId } };
    case 'press_key':
      return { method: 'POST', path: `/tabs/${args.tabId}/press`, auth: 'accessKey', responseKind: 'json', body: { userId, key: args.key } };
    case 'select':
      return { method: 'POST', path: `/tabs/${args.tabId}/select`, auth: 'accessKey', responseKind: 'json', body: { ...without(args), userId } };
    case 'viewport':
      return { method: 'POST', path: `/tabs/${args.tabId}/viewport`, auth: 'accessKey', responseKind: 'json', body: { userId, width: args.width, height: args.height } };
    case 'wait_for':
      return { method: 'POST', path: `/tabs/${args.tabId}/wait`, auth: 'accessKey', responseKind: 'json', body: { ...without(args), userId } };
    case 'extract_structured':
      return { method: 'POST', path: `/tabs/${args.tabId}/extract`, auth: 'accessKey', responseKind: 'json', body: { userId, schema: args.schema } };
    case 'get_links': {
      const params = new URLSearchParams({ userId });
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      if (args.offset != null && args.offset !== '') params.set('offset', String(args.offset));
      return { method: 'GET', path: `/tabs/${args.tabId}/links?${params}`, auth: 'accessKey', responseKind: 'json' };
    }
    case 'images': {
      const params = new URLSearchParams({ userId });
      if (args.kind) params.set('kind', String(args.kind));
      if (args.limit != null && args.limit !== '') params.set('limit', String(args.limit));
      if (args.includeData === true || args.includeData === 'true') params.set('includeData', 'true');
      if (args.maxBytes != null && args.maxBytes !== '') params.set('maxBytes', String(args.maxBytes));
      return { method: 'GET', path: `/tabs/${args.tabId}/images?${params}`, auth: 'accessKey', responseKind: 'json' };
    }
    case 'resolve_blobs':
      return {
        method: 'POST',
        path: `/tabs/${args.tabId}/resolve-blobs`,
        auth: 'accessKey',
        responseKind: 'json',
        body: { userId, ...(Array.isArray(args.blobUrls) ? { blobUrls: args.blobUrls } : {}) },
      };
    case 'list_tabs':
      return {
        method: 'GET',
        path: `/tabs?${new URLSearchParams({ userId })}`,
        auth: 'accessKey',
        responseKind: 'json',
      };
    case 'import_cookies':
      // Async (Netscape parse + path check) — caller must use buildCookieRequest().
      throw new Error('import_cookies requires buildCookieRequest() (async cookie parsing)');
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Cookie import is special: the Netscape file must be parsed locally (matching
 * the OpenClaw plugin) and the REST route accepts a parsed `{ cookies: [...] }`
 * body, never a path. This function does the parse and returns a request spec
 * that the host fetch layer can dispatch like any other tool.
 *
 * @param {{cookiesPath: string, domainSuffix?: string}} args
 * @param {CallContext} ctx
 * @param {{apiKey: string, cookiesDir: string}} config - server config (apiKey + cookiesDir).
 * @returns {Promise<RequestSpec & {meta: {imported: number, userId: string}}>}
 * @throws {Error} if CAMOFOX_API_KEY is unset.
 */
export async function buildCookieRequest(args, ctx, config) {
  if (!config.apiKey) {
    throw new Error(
      'CAMOFOX_API_KEY is not set. Cookie import is disabled unless both the server and the host (MCP/OpenClaw) have CAMOFOX_API_KEY.'
    );
  }
  const cookies = await readCookieFile({
    cookiesDir: config.cookiesDir,
    cookiesPath: args.cookiesPath,
    domainSuffix: args.domainSuffix,
  });
  return {
    method: 'POST',
    path: `/sessions/${encodeURIComponent(ctx.userId)}/cookies`,
    auth: 'apiKey',
    responseKind: 'json',
    body: { cookies },
    meta: { imported: cookies.length, userId: ctx.userId },
  };
}

/**
 * Resolve which bearer token a request needs, given server config.
 * @param {RequestSpec} spec
 * @param {{accessKey?: string, apiKey?: string}} config
 * @returns {{header?: {Authorization: string}, missing?: string}}
 */
export function authHeaders(spec, config) {
  if (spec.auth === 'accessKey') {
    if (!config.accessKey) return {}; // server not gated — no header needed
    return { Authorization: `Bearer ${config.accessKey}` };
  }
  if (spec.auth === 'apiKey') {
    // apiKey presence is enforced by buildCookieRequest(); here we only attach it.
    return { Authorization: `Bearer ${config.apiKey}` };
  }
  return {};
}

/**
 * Execute a request spec against a REST base URL. Shared by the MCP server and
 * the OpenClaw plugin so the wire-level behavior (auth headers, image decoding,
 * error formatting) is identical across hosts.
 *
 * @param {string} baseUrl - REST server origin (e.g. http://localhost:9377).
 * @param {RequestSpec} spec
 * @param {{accessKey?: string, apiKey?: string}} config
 * @returns {Promise<unknown>} JSON value, or an image content block for image specs.
 * @throws {Error} on non-2xx, or when an image route returns non-image bytes.
 */
export async function fetchSpec(baseUrl, spec, config) {
  const headers = {
    'Content-Type': 'application/json',
    ...authHeaders(spec, config),
  };
  const res = await fetch(`${baseUrl}${spec.path}`, {
    method: spec.method,
    headers,
    body: spec.body ? JSON.stringify(spec.body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text}`);
  }
  if (spec.responseKind === 'image') {
    const contentType = res.headers.get('content-type') || '';
    // Guard: server may return JSON/text (e.g. error with 200) — don't base64 it.
    if (!contentType.startsWith('image/')) {
      const text = await res.text();
      throw new Error(`Screenshot failed: ${text}`);
    }
    const data = Buffer.from(await res.arrayBuffer()).toString('base64');
    return { type: 'image', data, mimeType: contentType };
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Composite tools
//
// One REST call per tool is the rule, but a few sequences are worth a single
// agent turn: a run of clicks, a filled form, and the navigate/scroll-then-read
// pairs. Each composite declares its first call through buildRequest(), so the
// OpenAPI docs and the HTTP↔tool parity gate still see a real route. Independent
// steps report per-step failures; steps that depend on earlier ones stop.
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Settle deadline shared by the navigate-style composites. */
function clampTimeout(value) {
  const ms = Number(value ?? 10000) || 10000;
  return Math.min(Math.max(ms, 1000), 120000);
}

/** One self-contained boolean expression: is this text on the page? */
function textProbe(text, caseSensitive = false) {
  const needle = String(text ?? '');
  return caseSensitive
    ? `(() => { const body = document.body; return !!body && body.innerText.includes(${JSON.stringify(needle)}); })()`
    : `(() => { const body = document.body; return !!body && body.innerText.toLowerCase().includes(${JSON.stringify(needle.toLowerCase())}); })()`;
}

function selectorProbe(selector) {
  return `document.querySelector(${JSON.stringify(String(selector ?? ''))}) !== null`;
}

/** Snapshot without the screenshot: composites answer in text, not image blocks. */
function textSnapshotSpec(args, ctx) {
  const params = new URLSearchParams({ userId: ctx.userId, includeScreenshot: 'false' });
  if (args.offset != null && args.offset !== '') params.set('offset', String(args.offset));
  return {
    method: 'GET',
    path: `/tabs/${args.tabId}/snapshot?${params}`,
    auth: 'accessKey',
    responseKind: 'json',
  };
}

async function pollProbe(tool, args, call, { timeoutMs, label }) {
  const started = Date.now();
  for (;;) {
    let hit = false;
    try {
      hit = (await call(tool, args))?.result === true;
    } catch {
      // The page is still settling; keep polling until the deadline.
    }
    if (hit) return { found: true, waitedMs: Date.now() - started };
    if (Date.now() - started >= timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    await sleep(400);
  }
}

const COMPOSITE_RUNNERS = {
  async batch_click({ args, call }) {
    const clicks = Array.isArray(args.clicks) ? args.clicks : [];
    if (!clicks.length) throw new Error('clicks must be a non-empty array of { ref | selector }');
    if (clicks.length > 10) throw new Error('batch_click takes at most 10 clicks');
    const gap = Number(args.delayMs ?? 200);
    const results = [];
    for (const click of clicks) {
      const target = click?.ref || click?.selector;
      if (!target) {
        results.push({ ok: false, error: 'each click needs a ref or a selector' });
        continue;
      }
      try {
        const payload = await call('click', { tabId: args.tabId, ref: click.ref, selector: click.selector });
        results.push({ ok: true, target, navigated: payload?.navigated === true });
      } catch (err) {
        results.push({ ok: false, target, error: err.message });
      }
      if (gap > 0) await sleep(gap);
    }
    return {
      tabId: args.tabId,
      results,
      clicked: results.filter((entry) => entry.ok).length,
      failed: results.filter((entry) => !entry.ok).length,
    };
  },

  async fill_form({ args, call }) {
    const fields = Array.isArray(args.fields) ? args.fields : [];
    if (!fields.length) throw new Error('fields must be a non-empty array of { ref | selector, text }');
    if (fields.length > 20) throw new Error('fill_form takes at most 20 fields');
    const results = [];
    for (const field of fields) {
      const target = field?.ref || field?.selector;
      if (!target) {
        results.push({ ok: false, error: 'each field needs a ref or a selector' });
        break;
      }
      try {
        await call('type_text', {
          tabId: args.tabId,
          ref: field.ref,
          selector: field.selector,
          text: String(field.text ?? ''),
        });
        results.push({ ok: true, target });
      } catch (err) {
        // Typing into the rest of the form would only compound a wrong guess.
        results.push({ ok: false, target, error: err.message });
        break;
      }
    }
    let submitted = false;
    const submitTarget = args.submit && (args.submit.ref || args.submit.selector);
    if (submitTarget && results.length === fields.length && results.every((entry) => entry.ok)) {
      await call('click', { tabId: args.tabId, ref: args.submit.ref, selector: args.submit.selector });
      submitted = true;
    }
    return {
      tabId: args.tabId,
      results,
      filled: results.filter((entry) => entry.ok).length,
      total: fields.length,
      submitted,
    };
  },

  async type_and_submit({ args, call }) {
    if (!args.ref && !args.selector) throw new Error('ref or selector required');
    await call('type_text', { tabId: args.tabId, ref: args.ref, selector: args.selector, text: String(args.text ?? '') });
    const key = args.key || 'Enter';
    await call('press_key', { tabId: args.tabId, key });
    return { tabId: args.tabId, typed: true, key };
  },

  async navigate_and_snapshot({ args, ctx, call, callSpec }) {
    if (!args.url && !args.macro) throw new Error('url or macro is required');
    await call('navigate', { tabId: args.tabId, url: args.url, macro: args.macro, query: args.query });
    await call('wait_for', { tabId: args.tabId, timeout: clampTimeout(args.timeout), waitForNetwork: true });
    if (args.waitForText) {
      await pollProbe('wait_for_text', { tabId: args.tabId, text: args.waitForText, caseSensitive: args.caseSensitive }, call, {
        timeoutMs: clampTimeout(args.timeout),
        label: `text ${JSON.stringify(String(args.waitForText))}`,
      });
    }
    const snapshot = await callSpec(textSnapshotSpec(args, ctx));
    return {
      tabId: args.tabId,
      url: snapshot?.url ?? null,
      snapshot: snapshot?.snapshot,
      refsCount: snapshot?.refsCount,
      truncated: snapshot?.truncated,
    };
  },

  async scroll_and_snapshot({ args, ctx, call, callSpec }) {
    const direction = args.direction || 'down';
    const amount = Number(args.amount ?? 500);
    await call('scroll', { tabId: args.tabId, direction, amount });
    await sleep(Math.max(0, Number(args.waitMs ?? 500)));
    const snapshot = await callSpec(textSnapshotSpec(args, ctx));
    return {
      tabId: args.tabId,
      scrolled: { direction, amount },
      snapshot: snapshot?.snapshot,
      refsCount: snapshot?.refsCount,
      truncated: snapshot?.truncated,
    };
  },

  async web_search({ args, ctx, call, callSpec }) {
    if (args.engine === 'custom') {
      if (!args.url) throw new Error('engine "custom" needs a url');
      await call('navigate', { tabId: args.tabId, url: args.url });
    } else {
      const macro = `@${args.engine}_search`;
      if (!SEARCH_MACROS.includes(macro)) throw new Error(`unknown search engine "${args.engine}"`);
      if (!args.query) throw new Error('query is required');
      await call('navigate', { tabId: args.tabId, macro, query: String(args.query) });
    }
    await call('wait_for', { tabId: args.tabId, timeout: clampTimeout(args.timeout), waitForNetwork: true });
    const snapshot = await callSpec(textSnapshotSpec(args, ctx));
    return {
      tabId: args.tabId,
      url: snapshot?.url ?? null,
      snapshot: snapshot?.snapshot,
      refsCount: snapshot?.refsCount,
      truncated: snapshot?.truncated,
    };
  },

  async wait_for_text({ args, call }) {
    if (!args.text) throw new Error('text is required');
    return pollProbe('wait_for_text', { tabId: args.tabId, text: args.text, caseSensitive: args.caseSensitive }, call, {
      timeoutMs: clampTimeout(args.timeout),
      label: `text ${JSON.stringify(String(args.text))}`,
    });
  },

  async wait_for_selector({ args, call }) {
    if (!args.selector) throw new Error('selector is required');
    return pollProbe('wait_for_selector', { tabId: args.tabId, selector: args.selector }, call, {
      timeoutMs: clampTimeout(args.timeout),
      label: `selector ${args.selector}`,
    });
  },
};

/**
 * Build + dispatch a tool call end-to-end. The single entry point both hosts
 * call, so a tool's full behavior (request shape + auth + transport + response
 * shaping) lives in exactly one place. Hosts only differ in how they source
 * `ctx` (userId/sessionKey) and `config`. A composite tool returns its primary
 * `spec` plus the aggregated sequence result as `payload`.
 *
 * @param {string} name - Tool name.
 * @param {Record<string, unknown>} args - Tool arguments.
 * @param {CallContext} ctx - { userId, sessionKey }.
 * @param {string} baseUrl - REST server origin.
 * @param {{apiKey?: string, accessKey?: string, cookiesDir: string}} config - server config.
 * @returns {Promise<{spec: RequestSpec, payload: unknown}>}
 */
export async function runTool(name, args, ctx, baseUrl, config) {
  const { userId, sessionKey, ...rest } = args;
  // A profile is a signed-in identity, so a host reaches only the ones its operator listed.
  if (userId && userId !== ctx.userId && !(config.allowedUserIds || []).includes(userId)) {
    throw new Error(`userId "${userId}" is not in CAMOFOX_MCP_USER_IDS`);
  }
  ctx = { userId: userId || ctx.userId, sessionKey: sessionKey || ctx.sessionKey };
  args = rest;
  const composite = COMPOSITE_RUNNERS[name];
  if (composite) {
    const call = (tool, subArgs) => fetchSpec(baseUrl, buildRequest(tool, subArgs, ctx), config);
    const callSpec = (spec) => fetchSpec(baseUrl, spec, config);
    return {
      spec: buildRequest(name, args, ctx),
      payload: await composite({ args, ctx, call, callSpec }),
    };
  }
  if (name === 'evaluate_js' && args.timeoutMs > 30000) return runEvaluateJob(args, ctx, baseUrl, config);
  const spec =
    name === 'import_cookies'
      ? await buildCookieRequest(args, ctx, config)
      : buildRequest(name, args, ctx);
  const payload = await fetchSpec(baseUrl, spec, config);
  return { spec, payload };
}

/**
 * A long evaluate runs as a server job read back in short waits: Node fetch drops a response
 * slower than 300 s. A server without jobs answers the start request synchronously instead.
 */
async function runEvaluateJob(args, ctx, baseUrl, config) {
  const spec = buildRequest('evaluate_js', args, ctx);
  spec.body.async = true;
  const deadline = Date.now() + args.timeoutMs + 60000;
  let payload = await fetchSpec(baseUrl, spec, config);
  while (payload?.jobId && payload.state === 'running') {
    if (Date.now() > deadline) {
      throw new Error(`504: ${JSON.stringify({ ...payload, code: 'evaluate_timeout', tabKept: true, error: 'job still running past its deadline' })}`);
    }
    const params = new URLSearchParams({ userId: ctx.userId, waitMs: '60000' });
    payload = await fetchSpec(baseUrl, {
      method: 'GET',
      path: `/tabs/${args.tabId}/evaluate/${payload.jobId}?${params}`,
      auth: 'accessKey',
      responseKind: 'json',
    }, config);
  }
  if (payload?.jobId && payload.state !== 'done') {
    throw new Error(`${payload.state === 'timeout' ? 504 : 500}: ${JSON.stringify(payload)}`);
  }
  return { spec, payload };
}

/**
 * Shape a REST JSON payload into MCP/OpenClaw content blocks.
 *
 * - snapshot: splits the embedded screenshot out as an image block
 * - image: already an image block produced by the fetch layer
 * - json (default): pretty-printed JSON text block
 *
 * @param {RequestSpec} spec
 * @param {unknown} payload - JSON value ('json'/'snapshot') or an image block ('image').
 * @returns {Array<{type: string, text?: string, data?: string, mimeType?: string}>}
 */
export function adaptResponse(spec, payload) {
  if (spec.responseKind === 'image') {
    return [payload];
  }
  if (spec.responseKind === 'snapshot') {
    const { screenshot, ...rest } = /** @type {any} */ (payload) || {};
    const content = [{ type: 'text', text: JSON.stringify(rest, null, 2) }];
    if (screenshot?.data) {
      content.push({
        type: 'image',
        data: screenshot.data,
        mimeType: screenshot.mimeType || 'image/png',
      });
    }
    return content;
  }
  // Cookie import: surface the parsed count alongside the server reply.
  if (spec.meta && spec.meta.imported != null) {
    return [
      {
        type: 'text',
        text: JSON.stringify({ imported: spec.meta.imported, userId: spec.meta.userId, result: payload }, null, 2),
      },
    ];
  }
  return [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
}
