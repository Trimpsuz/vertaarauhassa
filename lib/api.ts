import axios from 'axios';
import { toast } from 'sonner';
import { v4 as uuidv4 } from 'uuid';
import { getDatesInRange, parse, type JourneyOption } from './utils';

const TRPC_ENDPOINT = '/api/trpc';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BATCH_SIZE = 5;
const MAX_BATCH_URL_LENGTH = 6_000;
const VR_WAF_DOMAIN = 'www.vr.fi';
const VR_WAF_SCRIPT_URL = 'https://2fb5d65e59af.edge.sdk.awswaf.com/2fb5d65e59af/da379df32448/challenge.js';

let stationRequest: Promise<Station[]> | undefined;
let wafLoad: Promise<AwsWafIntegration | null> | undefined;
let wafRefresh: Promise<Record<string, string>> | undefined;

interface AwsWafIntegration {
  getToken: () => Promise<string | null>;
  forceRefreshToken?: () => Promise<string | null>;
}

const getAwsWafIntegration = () => (typeof window === 'undefined' ? undefined : (window as Window & { AwsWafIntegration?: AwsWafIntegration }).AwsWafIntegration);

const rewriteAwsWafBody = (body: BodyInit) => {
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && 'domain' in parsed) {
        parsed.domain = VR_WAF_DOMAIN;
        return JSON.stringify(parsed);
      }
    } catch {
      return body;
    }
    return body;
  }

  if (body instanceof FormData) {
    const metadata = body.get('solution_metadata');
    if (typeof metadata === 'string') {
      try {
        const parsed = JSON.parse(metadata) as Record<string, unknown>;
        parsed.domain = VR_WAF_DOMAIN;
        body.set('solution_metadata', JSON.stringify(parsed));
      } catch {}
    }
  }

  return body;
};

const patchAwsWafFetch = () => {
  const currentFetch = window.fetch;
  if ('__vrWafPatched' in currentFetch) return;

  const patchedFetch: typeof window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    if (url.includes('awswaf.com') && init?.body) {
      init = { ...init, body: rewriteAwsWafBody(init.body) };
    }
    return currentFetch.call(window, input, init);
  };
  Object.assign(patchedFetch, { __vrWafPatched: true });
  window.fetch = patchedFetch;
};

const loadScript = () =>
  new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = VR_WAF_SCRIPT_URL;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load the VR WAF challenge'));
    document.head.appendChild(script);
  });

const loadAwsWaf = () => {
  wafLoad ??= (async () => {
    patchAwsWafFetch();
    if (!getAwsWafIntegration()) await loadScript();
    return getAwsWafIntegration() ?? null;
  })()
    .catch(() => null)
    .finally(() => {
      wafLoad = undefined;
    });

  return wafLoad;
};

const tokenHeaders = (token: string | null): Record<string, string> => (token ? { 'x-aws-waf-token': token } : {});

const getWafHeaders = async (): Promise<Record<string, string>> => {
  const integration = await loadAwsWaf();
  if (!integration) return {};

  const token = await integration.getToken().catch(() => null);
  return tokenHeaders(token);
};

const refreshWafHeaders = (staleToken?: string) => {
  wafRefresh ??= (async () => {
    const integration = await loadAwsWaf();
    if (!integration) return {};

    let token = await integration.getToken().catch(() => null);
    if (token && token !== staleToken) return tokenHeaders(token);
    if (!integration.forceRefreshToken) return tokenHeaders(token);

    await integration.forceRefreshToken().catch(() => null);
    for (let attempt = 0; attempt < 50; attempt++) {
      token = await integration.getToken().catch(() => null);
      if (token && token !== staleToken) return tokenHeaders(token);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return tokenHeaders(token);
  })().finally(() => {
    wafRefresh = undefined;
  });

  return wafRefresh;
};

const isWafBlocked = (error: unknown) => axios.isAxiosError(error) && error.response?.status === 403;

const requestWithWafRetry = async <T>(request: (headers: Record<string, string>) => Promise<T>, headers?: Record<string, string>) => {
  const initialHeaders = headers ?? (await getWafHeaders());
  try {
    return await request(initialHeaders);
  } catch (error) {
    if (!isWafBlocked(error)) throw error;
    const refreshedHeaders = await refreshWafHeaders(initialHeaders['x-aws-waf-token']);
    return request(refreshedHeaders);
  }
};

type PassengerType = 'ADULT' | 'CHILD' | 'PENSIONER' | 'STUDENT' | 'CONSCRIPT' | 'FDFCONTRACT';

export interface Station {
  code: string;
  name: string;
}

interface StationListResult {
  stations: Record<string, { abbreviation: string; name: string }>;
}

interface JourneyPassenger {
  key: string;
  type: PassengerType;
  wheelchair: false;
  bicycle?: { amount: number };
  vehicles: never[];
}

interface TrpcBatchItem<T> {
  result?: {
    data: T;
  };
  error?: unknown;
}

type TrpcResponse<T> = TrpcBatchItem<T> | TrpcBatchItem<T>[];

type JourneySearchResult =
  | {
      status: 'success';
      options: JourneyOption[];
    }
  | {
      status: 'error';
      error: unknown;
    };

type CreateSalesSessionResult =
  | {
      success: true;
      data: string;
    }
  | {
      success: false;
      error: unknown;
    };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const getErrorMessage = (error: unknown): string | undefined => {
  if (typeof error === 'string') {
    const message = error.trim();
    if (!message || message.startsWith('<') || message.length > 500) return undefined;
    return message;
  }
  if (error instanceof Error) return error.message;
  if (Array.isArray(error)) {
    for (const item of error) {
      const message = getErrorMessage(item);
      if (message) return message;
    }
    return undefined;
  }
  if (isRecord(error)) {
    if (typeof error.message === 'string') return error.message;
    if (error.error !== undefined) return getErrorMessage(error.error);
    if (error.data !== undefined) return getErrorMessage(error.data);
    if (error.json !== undefined) return getErrorMessage(error.json);
  }
  return undefined;
};

const getRequestErrorMessage = (error: unknown) => {
  if (axios.isAxiosError(error)) {
    const responseMessage = getErrorMessage(error.response?.data);
    if (responseMessage) return responseMessage;
    if (error.response?.status) return `VR API request failed (${error.response.status})`;
  }

  return getErrorMessage(error) || 'VR API request failed';
};

const getTrpcItems = <T>(response: TrpcResponse<T>) => (Array.isArray(response) ? response : [response]);

const getTrpcData = <T>(response: TrpcResponse<T>) => {
  const item = getTrpcItems(response)[0];
  if (item?.error) throw new Error(getErrorMessage(item.error) || 'VR API request failed');
  if (!item?.result) throw new Error('VR API returned an invalid response');
  return item.result.data;
};

export const fetchStations = () => {
  stationRequest ??= (async () => {
    const response = await axios.get<TrpcResponse<StationListResult>>(`${TRPC_ENDPOINT}/station.getStations`, {
      params: {
        input: JSON.stringify({ locale: 'fi' }),
      },
      timeout: REQUEST_TIMEOUT_MS,
    });
    const result = getTrpcData(response.data);
    const stations = Object.values(result.stations)
      .map((station) => ({ code: station.abbreviation, name: station.name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fi'));

    if (stations.length === 0) throw new Error('VR API returned no stations');
    return stations;
  })().finally(() => {
    stationRequest = undefined;
  });

  return stationRequest;
};

const addPassengers = (passengers: JourneyPassenger[], type: PassengerType, count: number) => {
  for (let i = 0; i < count; i++) {
    passengers.push({ key: uuidv4(), type, wheelchair: false, vehicles: [] });
  }
};

export const searchJourney = async (
  origin: string,
  destination: string,
  startDate: string,
  endDate: string,
  adults: number,
  children: number,
  seniors: number,
  students: number,
  conscripts: number,
  fdfContract: number,
  stationMap: ReadonlyMap<string, string>,
  withBicycle = false,
) => {
  const dates = getDatesInRange(startDate, endDate);
  const passengers: JourneyPassenger[] = [];

  addPassengers(passengers, 'ADULT', adults);
  addPassengers(passengers, 'CHILD', children);
  addPassengers(passengers, 'PENSIONER', seniors);
  addPassengers(passengers, 'STUDENT', students);
  addPassengers(passengers, 'CONSCRIPT', conscripts);
  addPassengers(passengers, 'FDFCONTRACT', fdfContract);

  if (withBicycle && passengers[0]) passengers[0].bicycle = { amount: 1 };

  const chunks: Array<Array<Record<string, unknown>>> = [];
  let chunk: Array<Record<string, unknown>> = [];
  let chunkLength = 0;

  for (const date of dates) {
    const input = {
      locale: 'fi',
      arrivalStation: destination,
      departureStation: origin,
      departureTime: date,
      passengers,
      placeTypes: ['SEAT', 'CABIN_SEAT', 'CABIN_BED'],
      filters: [],
      scope: 'ANY',
    };
    const inputLength = encodeURIComponent(JSON.stringify(input)).length + 8;

    if (chunk.length > 0 && (chunk.length >= MAX_BATCH_SIZE || chunkLength + inputLength > MAX_BATCH_URL_LENGTH)) {
      chunks.push(chunk);
      chunk = [];
      chunkLength = 0;
    }

    chunk.push(input);
    chunkLength += inputLength;
  }
  if (chunk.length > 0) chunks.push(chunk);

  const wafHeaders = await getWafHeaders();
  const requests = chunks.map((batch) =>
    requestWithWafRetry(
      (headers) =>
        axios.get<TrpcResponse<JourneySearchResult>>(`${TRPC_ENDPOINT}/${batch.map(() => 'journey.searchJourney').join(',')}`, {
          params: {
            batch: 1,
            input: JSON.stringify(Object.fromEntries(batch.map((input, index) => [index, input]))),
          },
          headers,
          timeout: REQUEST_TIMEOUT_MS,
        }),
      wafHeaders,
    ),
  );

  const responses = await Promise.allSettled(requests);
  const results: ReturnType<typeof parse> = [];
  let firstError: unknown;

  responses.forEach((response) => {
    if (response.status === 'rejected') {
      firstError ??= response.reason;
      return;
    }

    getTrpcItems(response.value.data).forEach((item) => {
      try {
        const searchResult = getTrpcData(item);
        if (searchResult.status === 'error') {
          throw new Error(getErrorMessage(searchResult.error) || 'Journey search failed');
        }
        results.push(...parse(searchResult.options, stationMap));
      } catch (error) {
        firstError ??= error;
      }
    });
  });

  if (firstError) toast.error(getRequestErrorMessage(firstError));

  return results;
};

export const createSalesSession = async (journeyOptionId: string) => {
  try {
    const response = await requestWithWafRetry((headers) =>
      axios.post<TrpcResponse<CreateSalesSessionResult>>(
        `${TRPC_ENDPOINT}/sales.createNewSalesSession`,
        { 0: { journeyOptionId } },
        {
          params: { batch: 1 },
          headers,
          timeout: REQUEST_TIMEOUT_MS,
        },
      ),
    );
    const result = getTrpcData(response.data);

    if (!result.success) throw new Error(getErrorMessage(result.error) || 'Could not create a sales session');
    return result.data;
  } catch (error) {
    toast.error(getRequestErrorMessage(error));
    return null;
  }
};
