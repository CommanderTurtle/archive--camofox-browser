// Opt-in fetch/XHR abort + mock rules for one page.
//
// Ported from the CamoFox 2.5.0 line (src/services/network-interception.ts).
// Page routes run before context routes, so `fallback()` preserves the existing
// navigation guard: overrides never apply to navigations, redirects or documents.

const PATTERN = '**/*';

export class NetworkInterceptor {
  constructor(page) {
    this.page = page;
    this.rules = new Map();
    this.installation = undefined;
    this.revision = 0;
    this.closed = false;
  }

  handle = async (route) => {
    const request = route.request();
    if (request.isNavigationRequest() || !['fetch', 'xhr'].includes(request.resourceType())) {
      return route.fallback();
    }
    const rule = this.rules.get(`${request.method()} ${request.url()}`);
    if (!rule) return route.fallback();
    if (rule.action === 'abort') return route.abort('blockedbyclient');
    return route.fulfill({ status: rule.status, contentType: rule.contentType, body: rule.body });
  };

  /**
   * Replace the active rule set. Returns false when a newer call superseded
   * this one or the page closed while the route handler was installing.
   */
  async replace(rules) {
    const revision = ++this.revision;
    if (this.closed) return false;
    if (rules.length && !this.installation) {
      this.installation = this.page.route(PATTERN, this.handle).catch((error) => {
        this.installation = undefined;
        throw error;
      });
    }
    if (rules.length) await this.installation;
    if (this.closed || revision !== this.revision) return false;
    this.rules = new Map(rules.map((rule) => [`${rule.method} ${rule.url}`, rule]));
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.rules.clear();
    void this.installation?.then(() => this.page.unroute(PATTERN, this.handle)).catch(() => {});
  }
}
