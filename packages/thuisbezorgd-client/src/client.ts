import fetch from 'node-fetch';
import type {
  Address,
  AddressInput,
  Cart,
  CartItemOption,
  Order,
  OrderTracking,
  OrderStatus,
  PaymentMethod,
  PlatformClient,
  Restaurant,
  RestaurantWithMenu,
  SearchParams,
} from '@orderfood/shared';
import {
  AuthError,
  NotFoundError,
  PlatformError,
  ValidationError,
} from '@orderfood/shared';
import {
  loadCredentials,
  refreshCredentials,
  saveCredentials,
  type ThuisbezorgdCredentials,
} from './auth.js';
import {
  mapBasketSummary,
  mapCheckoutCart,
  mapRestaurantMenu,
  mapRestaurantSummary,
  mapSavedAddresses,
  mapWalletPaymentMethods,
  mapOrderHistoryItem,
  mapOrderStatus,
} from './mappers.js';
import type {
  TBBasketResponse,
  TBAddressMutationPayload,
  TBCheckoutResponse,
  TBDiscoveryResponse,
  TBGeocodeResponse,
  TBListingPageState,
  TBRestaurantCdnData,
  TBSavedAddress,
  TBSavedAddressesResponse,
  TBWalletResponse,
  TBOrderHistoryResponse,
  TBOrderStatusResponse,
} from './types.js';

const BASE = 'https://www.thuisbezorgd.nl/en';
const REST_BASE = 'https://rest.api.eu-central-1.production.jet-external.com';
const BASKET_STUB_MESSAGE = 'basket endpoints not yet captured';
// The menu CDN the website itself reads: public JSON files, no sign-in.
const MENU_CDN = 'https://globalmenucdn.eu-central-1.production.jet-external.com';

export class ThuisbezorgdClient implements PlatformClient {
  private credentials: ThuisbezorgdCredentials | null = null;
  private basketId: string | null = null;
  private lastSearchZipCode: string | null = null;
  private lastSearchGeoLocation:
    | { latitude: number; longitude: number }
    | null = null;
  private readonly discoveredRestaurants = new Map<string, Restaurant>();

  async searchRestaurants(params: SearchParams): Promise<Restaurant[]> {
    const geocode = await this.restRequest<TBGeocodeResponse>('/geocode/nl', {
      method: 'POST',
      body: JSON.stringify({
        addressLines: [params.location],
        noPostcodeFilter: false,
      }),
    });
    const [longitude, latitude] = geocode.geometry.coordinates;
    this.lastSearchGeoLocation = { latitude, longitude };
    this.lastSearchZipCode =
      normalizeZipCode(geocode.properties?.structuredAddress?.postcode) ??
      extractZipCode(params.location);

    const query = new URLSearchParams({
      latitude: String(latitude),
      longitude: String(longitude),
      serviceType: params.service_type ?? 'delivery',
      ratingsOutOfFive: 'true',
      'include-test-partners': 'false',
      'je-tgl-ops_include_closed': 'true',
      defaultLayout: 'variant_2',
    });
    const discovery = await this.restGet<TBDiscoveryResponse>(
      `/discovery/nl/restaurants/enriched?${query}`,
      'application/json;v=3',
    );

    let restaurants = discovery.restaurants.map((restaurant) => {
      const fee = discovery.deliveryFees?.restaurants?.[restaurant.id];
      const summary = mapRestaurantSummary({
        ...restaurant,
        deliveryFees: fee ? {
          byMinFee: {
            minimumAmount: fee.minimumOrderValue,
            fee: fee.bands?.[0]?.fee,
          },
        } : restaurant.deliveryFees,
      }, fee);
      this.discoveredRestaurants.set(summary.id, summary);
      return summary;
    });

    if (params.open_now) {
      restaurants = restaurants.filter((restaurant) =>
        params.service_type === 'collection'
          ? restaurant.open_for_collection_now
          : restaurant.open_for_delivery_now,
      );
    }

    if (params.query) {
      const query = params.query.toLowerCase();
      restaurants = restaurants.filter((restaurant) =>
        restaurant.name.toLowerCase().includes(query),
      );
    }

    if (params.cuisine) {
      const cuisine = params.cuisine.toLowerCase();
      restaurants = restaurants.filter((restaurant) =>
        restaurant.cuisine.some((entry) => entry.toLowerCase().includes(cuisine)),
      );
    }

    return sortRestaurants(restaurants, params.sort_by);
  }

  async getRestaurant(restaurantId: string): Promise<RestaurantWithMenu> {
    const restaurant = await fetchMenu(restaurantId);
    const menu = mapRestaurantMenu(restaurant);
    const discovery = this.discoveredRestaurants.get(restaurantId);
    return {
      ...menu,
      ...discovery,
      categories: menu.categories,
      image_url: menu.image_url ?? discovery?.image_url,
    };
  }

  async getCart(): Promise<Cart | null> {
    if (!this.basketId) return null;
    const checkout = await this.restGet<TBCheckoutResponse>(
      `/checkout/nl/${this.basketId}`,
      'application/json;v=2',
    );
    return mapCheckoutCart(checkout);
  }

  async addToCart(
    restaurantId: string,
    itemId: string,
    quantity: number,
    options?: CartItemOption[],
  ): Promise<Cart> {
    const restaurant = await fetchMenu(restaurantId);
    const product = buildBasketProduct(restaurant, itemId, quantity, options ?? []);
    const location = resolveOrderLocation(
      restaurant,
      this.lastSearchZipCode,
      this.lastSearchGeoLocation,
    );

    if (!this.basketId) {
      const basket = await this.restRequest<TBBasketResponse>(
        '/basket',
        {
          method: 'POST',
          body: JSON.stringify({
            deals: [],
            products: [product],
            orderDetails: {
              location: {
                zipCode: location.zipCode,
                geoLocation: location.geoLocation,
              },
            },
            menuGroupId: product.menuGroupId,
            restaurantSeoName: restaurant.restaurantInfo.seoName,
            serviceType: 'delivery',
            consents: [],
          }),
        },
        'application/json;v=1.0',
      );
      this.basketId = basket.BasketId;
      return mapBasketSummary(basket);
    }

    const basket = await this.restRequest<TBBasketResponse>(
      `/basket/${this.basketId}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          basketId: this.basketId,
          deal: { added: [] },
          product: { added: [product] },
          orderDetails: {
            location: {
              zipCode: { value: location.zipCode },
              geoLocation: { value: location.geoLocation },
            },
          },
          selectedServiceType: {
            date: new Date().toISOString(),
            value: 'delivery',
          },
          consents: [],
          restaurantSeoName: restaurant.restaurantInfo.seoName,
        }),
      },
      'application/json;v=1.0',
    );
    this.basketId = basket.BasketId;
    return mapBasketSummary(basket);
  }

  async clearCart(): Promise<void> {
    if (!this.basketId) return;
    try {
      await this.restRequest(`/basket/${this.basketId}`, {
        method: 'DELETE',
      });
    } catch (error) {
      // Checkout can invalidate the basket before the explicit delete reaches
      // the basket service. A missing basket is already the desired result.
      if (!(error instanceof NotFoundError)) throw error;
    } finally {
      this.basketId = null;
    }
  }

  async getSavedAddresses(): Promise<Address[]> {
    const response = await this.restGet<TBSavedAddressesResponse>(
      '/applications/international/consumer/me/address',
    );
    return mapSavedAddresses(response);
  }

  async addAddress(address: AddressInput): Promise<Address> {
    const payload = await this.buildAddressPayload(address);
    const response = await this.restRequest<TBSavedAddress>(
      '/applications/international/consumer/me/address',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return this.resolveSavedAddress(response, address);
  }

  async updateAddress(addressId: string, address: AddressInput): Promise<Address> {
    const payload = await this.buildAddressPayload(address);
    const response = await this.restRequest<TBSavedAddress>(
      `/applications/international/consumer/me/address/${encodeURIComponent(addressId)}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    );
    return this.resolveSavedAddress(response, address, addressId);
  }

  async deleteAddress(addressId: string): Promise<void> {
    await this.restRequest(
      `/applications/international/consumer/me/address/${encodeURIComponent(addressId)}`,
      { method: 'DELETE' },
    );
  }

  async getPaymentMethods(): Promise<PaymentMethod[]> {
    const response = await this.restGet<TBWalletResponse>('/consumers/nl/wallet');
    return mapWalletPaymentMethods(response);
  }

  /**
   * Gets the current basket ready to be ordered and reports what paying for
   * it would involve. Pays nothing and orders nothing.
   *
   * The calls are the ones the website's checkout makes, taken from the Just
   * Eat UK client (github.com/foekey/just-eat-mcp), which runs on the same
   * platform under tenant "uk": fill in the customer and an as-soon-as-possible
   * time, point the checkout at the delivery address, then read the checkout
   * and the payment options for it.
   */
  async prepareOrder(addressId: string, debug = false): Promise<Record<string, unknown>> {
    if (!this.basketId) {
      throw new ValidationError('The basket is empty. Use add_to_cart first.', 'BASKET_EMPTY');
    }
    const basketId = this.basketId;
    const checkoutPath = `/checkout/nl/${basketId}`;
    const problems: string[] = [];
    const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

    const saved = await this.restGet<TBSavedAddressesResponse>(
      '/applications/international/consumer/me/address',
    );
    const address = (saved.Addresses ?? []).find((entry) => String(entry.AddressId) === addressId);
    if (!address) {
      throw new NotFoundError(
        `No saved address with id ${addressId}. Use get_saved_addresses.`,
        'ADDRESS_NOT_FOUND',
      );
    }

    let profile: Record<string, unknown> | null = null;
    try {
      profile = await this.restGet<Record<string, unknown>>(
        '/applications/international/consumer/me',
      );
      const fullName = String(profile.Name ?? '').trim();
      const [first, ...rest] = fullName.split(/\s+/);
      await this.restRequest(checkoutPath, {
        method: 'PATCH',
        body: JSON.stringify([
          {
            op: 'add',
            path: '/customer',
            value: {
              firstName: String(profile.FirstName ?? first ?? ''),
              lastName: String(profile.LastName ?? rest.join(' ')),
              phoneNumber: profile.PhoneNumber,
            },
          },
          { op: 'add', path: '/fulfilment/time', value: { asap: true, scheduled: null } },
        ]),
      });
    } catch (error) {
      problems.push(`Could not set the name, phone number and delivery time: ${describe(error)}`);
    }

    try {
      await this.restRequest(checkoutPath, {
        method: 'PATCH',
        body: JSON.stringify([
          {
            op: 'add',
            path: '/fulfilment/location',
            value: {
              geolocation: {
                latitude: address.Geolocation?.Latitude,
                longitude: address.Geolocation?.Longitude,
              },
              address: {
                locality: address.City,
                lines: [address.Line1, address.Line2].filter(Boolean),
                postalCode: address.ZipCode,
                additionalInformation: {
                  floor: address.AdditionalInformation?.Floor ?? '',
                  flatNumber: address.AdditionalInformation?.FlatNumber ?? '',
                  accessCode: address.AdditionalInformation?.AccessCode ?? '',
                },
              },
            },
          },
        ]),
      });
    } catch (error) {
      problems.push(`Could not set the delivery address: ${describe(error)}`);
    }

    type RawCheckout = {
      restaurant?: { id?: string; name?: string };
      serviceType?: string;
      purchase?: {
        total?: { price?: { amount?: number } };
        groups?: Array<{ products?: Array<{ name?: string; quantity?: number; price?: { amount?: number } }> }>;
      };
      fulfilment?: {
        location?: { address?: { lines?: string[]; locality?: string; postalCode?: string } };
      };
      issues?: Array<{ code?: string }>;
    };
    const checkout = await this.restGet<RawCheckout>(checkoutPath, 'application/json;v=2');
    let paymentOptions: unknown = null;
    try {
      // The path the website's own code uses (read from its checkout script on
      // 13 Dec 2026): options are listed per restaurant ("partner") for a checkout.
      const query = new URLSearchParams({
        serviceType: checkout.serviceType ?? 'delivery',
        checkoutId: basketId,
      });
      paymentOptions = await this.restGet<unknown>(
        `/payment/nl/partners/${encodeURIComponent(checkout.restaurant?.id ?? '')}/options?${query}`,
      );
    } catch (error) {
      problems.push(`Could not read the payment options: ${describe(error)}`);
    }

    const total = checkout.purchase?.total?.price?.amount ?? null;
    const delivery = checkout.fulfilment?.location?.address;
    for (const issue of checkout.issues ?? []) {
      problems.push(`Thuisbezorgd reports a checkout issue: ${issue.code ?? JSON.stringify(issue)}`);
    }
    if (total === null) problems.push('Could not read the order total.');
    const wantedPostcode = (address.ZipCode ?? '').replace(/\s+/g, '').toUpperCase();
    const actualPostcode = (delivery?.postalCode ?? '').replace(/\s+/g, '').toUpperCase();
    if (!actualPostcode) problems.push('The checkout has no delivery address.');
    else if (actualPostcode !== wantedPostcode) {
      problems.push(
        `The checkout would deliver to ${delivery?.postalCode}, not to the address asked for (${address.ZipCode}).`,
      );
    }

    return {
      ready: problems.length === 0,
      paid: false,
      summary: {
        restaurant: checkout.restaurant?.name,
        items: (checkout.purchase?.groups ?? []).flatMap((group) =>
          (group.products ?? []).map((product) => ({
            name: product.name,
            quantity: product.quantity,
            unit_price: product.price?.amount,
          })),
        ),
        total,
        deliver_to: delivery
          ? [...(delivery.lines ?? []), delivery.postalCode, delivery.locality].filter(Boolean).join(', ')
          : null,
      },
      problems,
      note: 'Nothing was ordered or paid. Placing the order is not built yet.',
      ...(debug ? { debug: { profile_fields: profile ? Object.keys(profile) : null, checkout, payment_options: paymentOptions } } : {}),
    };
  }

  async placeOrder(addressId: string, paymentMethodId: string): Promise<Order> {
    void addressId;
    void paymentMethodId;
    throw new ValidationError(
      'Thuisbezorgd payment is completed in the browser via Adyen. Finish checkout manually in the browser.',
      'PAYMENT_IN_BROWSER',
    );
  }

  async trackOrder(
    orderId: string,
  ): Promise<OrderTracking> {
    const response = await this.restGet<TBOrderStatusResponse>(
      `/consumer/me/orders/nl/${encodeURIComponent(orderId)}/status`,
    );
    const status = mapOrderStatus(response.status.value);
    const details = [
      `${response.restaurantName}: ${response.status.value}`,
      response.status.isDelayed ? 'delayed' : null,
      response.status.estimatedCompletion?.start && response.status.estimatedCompletion?.end
        ? `estimated ${response.status.estimatedCompletion.start}–${response.status.estimatedCompletion.end}`
        : response.status.currentDueDate
          ? `due ${response.status.currentDueDate}`
          : null,
    ].filter(Boolean).join('; ');
    return {
      status,
      details,
      raw_status: response.status.value,
      is_active: response.status.isActive,
      is_recent: response.status.isRecent,
      is_delayed: response.status.isDelayed,
      delay: response.status.delay,
      initial_due_date: response.status.initialDueDate,
      current_due_date: response.status.currentDueDate,
      estimated_start: response.status.estimatedCompletion?.start,
      estimated_end: response.status.estimatedCompletion?.end,
      confidence: response.status.confidence,
      service_type: response.serviceType,
      delivery_model: response.deliveryModel,
      is_for_delivery: response.isForDelivery,
      courier_tracking_available: Boolean(response.status.tracking),
      courier_chat_available: Boolean(response.status.courierChat),
      history: response.status.history?.map((event) => ({
        status: event.value,
        timestamp: event.timestamp,
        due_date: event.dueDate,
        confidence: event.confidence,
        reason: event.reason,
      })),
      upcoming: response.status.upcoming?.map((event) => event.value),
    };
  }

  async getOrderHistory(limit?: number): Promise<Order[]> {
    const response = await this.restGet<TBOrderHistoryResponse>(
      '/consumer/me/orders/nl?ratingsOutOfFive=true',
    );
    return response.orders.slice(0, limit ?? 10).map(mapOrderHistoryItem);
  }

  async cancelOrder(orderId: string): Promise<void> {
    void orderId;
    throw basketStub();
  }

  private async getCreds(): Promise<ThuisbezorgdCredentials> {
    if (!this.credentials) {
      try {
        this.credentials = await loadCredentials();
      } catch {
        throw new AuthError(
          'Thuisbezorgd credentials not found. Run: npx orderfood setup --platform thuisbezorgd',
          'AUTH_MISSING',
        );
      }
    }
    if (this.credentials.expires_at <= Math.floor(Date.now() / 1000) + 60) {
      this.credentials = await refreshCredentials(this.credentials);
      await saveCredentials(this.credentials);
    }
    return this.credentials;
  }

  private async buildAddressPayload(address: AddressInput): Promise<TBAddressMutationPayload> {
    const postcode = normalizeZipCode(address.postcode);
    if (!postcode) {
      throw new ValidationError('A valid Dutch postcode is required.', 'INVALID_POSTCODE');
    }
    const geocode = await this.restRequest<TBGeocodeResponse>('/geocode/nl', {
      method: 'POST',
      body: JSON.stringify({
        addressLines: [`${address.street} ${address.street_number}, ${postcode} ${address.city}`],
        noPostcodeFilter: false,
      }),
    });
    const [longitude, latitude] = geocode.geometry.coordinates;
    return {
      AddressName: address.label ?? 'Address',
      City: address.city,
      ZipCode: postcode,
      Line1: address.street,
      Line2: address.street_number,
      Line3: address.notes ?? '',
      Line4: address.floor ?? '',
      AdditionalInformation: {
        Floor: address.floor,
        FlatNumber: address.apartment,
        AccessCode: address.access_code,
      },
      Geolocation: { Latitude: latitude, Longitude: longitude },
    };
  }

  private async resolveSavedAddress(
    response: TBSavedAddress,
    input: AddressInput,
    addressId?: string,
  ): Promise<Address> {
    if (response?.AddressId) return mapSavedAddresses({ Addresses: [response] })[0];
    const addresses = await this.getSavedAddresses();
    const expected = `${input.street} ${input.street_number}`.toLowerCase();
    const match = addresses.find((entry) =>
      entry.id === addressId || entry.formatted.toLowerCase().startsWith(expected),
    );
    if (!match) throw new NotFoundError('Saved address was not returned after mutation.', 'ADDRESS_NOT_FOUND');
    return match;
  }

  private async restGet<T>(
    path: string,
    contentType = 'application/json',
  ): Promise<T> {
    return this.restRequest<T>(path, { method: 'GET' }, contentType);
  }

  private async restRequest<T = void>(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      body?: string;
      headers?: Record<string, string>;
    },
    contentType = 'application/json',
  ): Promise<T> {
    const creds = await this.getCreds();
    const res = await fetch(`${REST_BASE}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${creds.access_token}`,
        accept: 'application/json, text/plain, */*',
        'accept-tenant': 'nl',
        'x-jet-application': 'OneWeb',
        'content-type': contentType,
        ...init.headers,
      },
      body: init.body,
    });

    if (res.status === 401 || res.status === 403) {
      throw new AuthError(
        'Thuisbezorgd access token expired. Re-run: npx orderfood setup --platform thuisbezorgd',
        'AUTH_EXPIRED',
      );
    }
    if (res.status === 404) {
      throw new NotFoundError(`Thuisbezorgd resource not found: ${path}`, 'NOT_FOUND');
    }
    if (!res.ok) {
      const responseBody = (await res.text()).slice(0, 500);
      throw new PlatformError(
        `Thuisbezorgd REST request failed: ${res.status}${responseBody ? ` ${responseBody}` : ''}`,
        'HTTP_ERROR',
        res.status,
      );
    }
    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }
}

export function parseListingState(html: string): TBListingPageState {
  return {
    restaurantList: extractNamedObject(
      html,
      'restaurantList',
    ) as TBListingPageState['restaurantList'],
    restaurants: extractNamedObject(
      html,
      'restaurants',
    ) as TBListingPageState['restaurants'],
  };
}

export function parseMenuState(html: string): TBRestaurantCdnData {
  const cdn = extractNamedObject(html, 'cdn') as {
    restaurant?: TBRestaurantCdnData;
  };
  if (!cdn.restaurant) {
    throw new NotFoundError(
      'Unable to parse Thuisbezorgd menu state',
      'MENU_PARSE_FAILED',
    );
  }
  const menuStateStart = html.indexOf('"truncatedItems":');
  if (menuStateStart === -1) return cdn.restaurant;
  return {
    ...cdn.restaurant,
    items: extractNamedObject(html, 'items', menuStateStart) as TBRestaurantCdnData['items'],
    modifierGroups: extractNamedArray(
      html,
      'modifierGroups',
      menuStateStart,
    ) as TBRestaurantCdnData['modifierGroups'],
    modifierSets: extractNamedArray(
      html,
      'modifierSets',
      menuStateStart,
    ) as TBRestaurantCdnData['modifierSets'],
  };
}

/**
 * A restaurant's menu, read from Thuisbezorgd's menu CDN. The restaurant's
 * web page embeds the same data, but that page sits behind a bot check that
 * refuses plain HTTP clients (403), so the page is no longer fetched.
 *
 * Three files per restaurant: a manifest (restaurant details, categories and
 * the names of the other two files), the items, and the item details
 * (modifier groups and sets). Their keys are PascalCase; the page's copy,
 * which the types describe, is the same data in camelCase.
 */
export async function fetchMenu(restaurantId: string): Promise<TBRestaurantCdnData> {
  const seoName = encodeURIComponent(restaurantId);
  const manifest = camelizeKeys(
    await fetchCdnJson(`${MENU_CDN}/${seoName}_nl_manifest_en.json`),
  ) as Record<string, unknown>;
  const itemsUrl = typeof manifest.itemsUrl === 'string' ? manifest.itemsUrl : null;
  const detailsUrl = typeof manifest.itemDetailsUrl === 'string' ? manifest.itemDetailsUrl : null;
  if (!itemsUrl || !manifest.restaurantInfo) {
    throw new NotFoundError('Unable to read the Thuisbezorgd menu manifest', 'MENU_PARSE_FAILED');
  }
  const [itemsFile, detailsFile] = await Promise.all([
    fetchCdnJson(`${MENU_CDN}/${encodeURIComponent(itemsUrl)}`).then(camelizeKeys),
    detailsUrl
      ? fetchCdnJson(`${MENU_CDN}/${encodeURIComponent(detailsUrl)}`).then(camelizeKeys)
      : Promise.resolve({}),
  ]) as [
    { items?: Array<{ id: string }> },
    { modifierGroups?: unknown[]; modifierSets?: unknown[] },
  ];
  return {
    ...manifest,
    items: Object.fromEntries((itemsFile.items ?? []).map((item) => [item.id, item])),
    modifierGroups: detailsFile.modifierGroups ?? [],
    modifierSets: detailsFile.modifierSets ?? [],
  } as unknown as TBRestaurantCdnData;
}

async function fetchCdnJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (res.status === 404 || res.status === 403) {
    throw new NotFoundError(`Thuisbezorgd menu not found: ${url}`, 'NOT_FOUND');
  }
  if (!res.ok) {
    throw new PlatformError(`Thuisbezorgd menu request failed: ${res.status}`, 'HTTP_ERROR', res.status);
  }
  return res.json();
}

/** Lower-cases the first letter of every object key, at every depth. */
export function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key.charAt(0).toLowerCase() + key.slice(1),
        camelizeKeys(entry),
      ]),
    );
  }
  return value;
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'accept-language': 'en-US,en;q=0.9',
    },
  });
  if (res.status === 404) {
    throw new NotFoundError(`Thuisbezorgd page not found: ${url}`, 'NOT_FOUND');
  }
  if (!res.ok) {
    throw new PlatformError(
      `Thuisbezorgd request failed: ${res.status}`,
      'HTTP_ERROR',
      res.status,
    );
  }
  return res.text();
}

function extractNamedObject(
  html: string,
  name: string,
  startIndex = 0,
): unknown {
  return extractNamedJson(html, name, startIndex, '{');
}

function extractNamedArray(
  html: string,
  name: string,
  startIndex = 0,
): unknown {
  return extractNamedJson(html, name, startIndex, '[');
}

function extractNamedJson(
  html: string,
  name: string,
  startIndex: number,
  openingCharacter: '{' | '[',
): unknown {
  const marker = `"${name}":`;
  const markerIndex = html.indexOf(marker, startIndex);
  if (markerIndex === -1) {
    throw new NotFoundError(
      `Unable to find "${name}" in Thuisbezorgd page state`,
      'STATE_NOT_FOUND',
    );
  }

  const valueStart = html.indexOf(openingCharacter, markerIndex + marker.length);
  if (valueStart === -1) {
    throw new NotFoundError(
      `Unable to find value start for "${name}"`,
      'STATE_NOT_FOUND',
    );
  }

  return JSON.parse(extractBalancedJson(html, valueStart));
}

function extractBalancedJson(source: string, startIndex: number): string {
  const openingCharacter = source[startIndex];
  const closingCharacter = openingCharacter === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < source.length; index += 1) {
    const ch = source[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      continue;
    }

    if (ch === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (ch === openingCharacter) {
      depth += 1;
    } else if (ch === closingCharacter) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIndex, index + 1);
      }
    }
  }

  throw new NotFoundError(
    'Unable to extract balanced JSON from Thuisbezorgd page state',
    'STATE_NOT_FOUND',
  );
}

function extractZipCode(location: string): string | null {
  const postcodeMatch = location.match(/\b\d{4}\s?[A-Za-z]{2}\b/);
  if (!postcodeMatch) return null;
  const normalized = postcodeMatch[0].replace(/\s+/g, '').toUpperCase();
  return `${normalized.slice(0, 4)} ${normalized.slice(4)}`;
}

function normalizeZipCode(postcode?: string): string | null {
  if (!postcode) return null;
  return extractZipCode(postcode);
}

function sortRestaurants(
  restaurants: Restaurant[],
  sortBy?: SearchParams['sort_by'],
): Restaurant[] {
  const sorted = [...restaurants];
  switch (sortBy) {
    case 'delivery_time':
      return sorted.sort(
        (left, right) => left.delivery_time_min - right.delivery_time_min,
      );
    case 'delivery_fee':
      return sorted.sort(
        (left, right) => left.delivery_fee - right.delivery_fee,
      );
    case 'rating':
    default:
      return sorted.sort((left, right) => right.rating - left.rating);
  }
}

function basketStub(): NotFoundError {
  return new NotFoundError(BASKET_STUB_MESSAGE, 'NOT_IMPLEMENTED');
}

function buildBasketProduct(
  restaurant: TBRestaurantCdnData,
  itemId: string,
  quantity: number,
  options: CartItemOption[],
) {
  const item = restaurant.items[itemId];
  const variation = item?.variations?.[0];
  if (!item || !variation || !variation.menuGroupIds?.[0]) {
    throw new NotFoundError(
      `Item ${itemId} not found in Thuisbezorgd restaurant ${restaurant.restaurantInfo.seoName}`,
      'ITEM_NOT_FOUND',
    );
  }

  const groupedOptions = new Map<string, string[]>();
  for (const option of options) {
    const entries = groupedOptions.get(option.group_id) ?? [];
    entries.push(option.option_id);
    groupedOptions.set(option.group_id, entries);
  }

  return {
    date: new Date().toISOString(),
    productId: variation.id,
    quantity,
    customerNotes: '',
    modifierGroups: [...groupedOptions.entries()].map(([groupId, modifierIds]) => ({
      modifierGroupId: groupId,
      modifiers: modifierIds.map((modifierId) => ({
        modifierId,
        quantity: 1,
      })),
    })),
    dealGroups: [],
    menuGroupId: variation.menuGroupIds[0],
  };
}

function resolveOrderLocation(
  restaurant: TBRestaurantCdnData,
  cachedZipCode: string | null,
  cachedGeoLocation: { latitude: number; longitude: number } | null,
) {
  const restaurantLocation = restaurant.restaurantInfo.location;
  const zipCode = cachedZipCode ?? restaurantLocation?.postCode;
  const geoLocation = cachedGeoLocation ?? {
    latitude: restaurantLocation?.latitude ?? 0,
    longitude: restaurantLocation?.longitude ?? 0,
  };

  if (!zipCode) {
    throw new ValidationError(
      'A delivery postcode is required before adding items to a Thuisbezorgd basket.',
      'ZIP_REQUIRED',
    );
  }

  return { zipCode, geoLocation };
}
