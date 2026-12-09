const rateLimits = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 8;
const KAKAO_LOCAL_API = "https://dapi.kakao.com/v2/local";

function getClientKey(req) {
  const forwardedFor = req.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor) {
    return forwardedFor.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function isRateLimited(key) {
  const now = Date.now();
  for (const [clientKey, entry] of rateLimits) {
    if (now - entry.startedAt >= RATE_LIMIT_WINDOW_MS) rateLimits.delete(clientKey);
  }

  const entry = rateLimits.get(key);
  if (!entry || now - entry.startedAt >= RATE_LIMIT_WINDOW_MS) {
    rateLimits.set(key, { startedAt: now, count: 1 });
    return false;
  }
  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) return true;
  entry.count += 1;
  return false;
}

async function requestKakao(path, parameters, apiKey) {
  const url = new URL(`${KAKAO_LOCAL_API}/${path}`);
  Object.entries(parameters).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(url, {
      headers: { Authorization: `KakaoAK ${apiKey}` },
      signal: controller.signal
    });
    if (!response.ok) {
      const details = await response.text();
      console.error(`Kakao Local ${path} request failed:`, response.status, details.slice(0, 1000));
      const error = new Error("지도 장소 검색 요청에 실패했습니다. 잠시 후 다시 시도해 주세요.");
      error.statusCode = 502;
      throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveArea(area, apiKey) {
  const keywordResult = await requestKakao("search/keyword.json", {
    query: area,
    size: 1
  }, apiKey);
  let document = keywordResult.documents?.[0];

  if (!document) {
    const addressResult = await requestKakao("search/address.json", {
      query: area,
      size: 1
    }, apiKey);
    document = addressResult.documents?.[0];
  }

  if (!document) {
    const error = new Error("입력한 지역을 지도에서 찾지 못했습니다. 역 이름이나 도로명 주소로 다시 검색해 주세요.");
    error.statusCode = 404;
    throw error;
  }
  return {
    latitude: Number(document.y),
    longitude: Number(document.x)
  };
}

function distanceBetweenMeters(first, second) {
  const radians = value => value * Math.PI / 180;
  const latitudeDelta = radians(second.latitude - first.latitude);
  const longitudeDelta = radians(second.longitude - first.longitude);
  const value = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude)) *
    Math.sin(longitudeDelta / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function validateRequest(body) {
  const dishes = Array.isArray(body?.dishes) && body.dishes.every(dish => typeof dish === "string")
    ? body.dishes.map(dish => dish.trim())
    : [];
  if (dishes.length < 1 || dishes.length > 3 || dishes.some(dish => !dish || dish.length > 80) ||
      new Set(dishes.map(dish => dish.normalize("NFKC").toLowerCase())).size !== dishes.length) {
    const error = new Error("검색할 서로 다른 안주 이름 1~3개가 필요합니다.");
    error.statusCode = 400;
    throw error;
  }

  const hasArea = typeof body.area === "string" && body.area.trim();
  const latitude = body.latitude;
  const longitude = body.longitude;
  const hasCoordinates = Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
    Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;

  if (!hasArea && !hasCoordinates) {
    const error = new Error("현재 위치를 확인하거나 검색할 지역을 입력해 주세요.");
    error.statusCode = 400;
    throw error;
  }
  if (hasArea && body.area.trim().length > 120) {
    const error = new Error("지역명은 120자 이내로 입력해 주세요.");
    error.statusCode = 400;
    throw error;
  }

  return {
    dishes,
    area: hasArea ? body.area.trim() : null,
    coordinates: hasArea ? null : { latitude, longitude }
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST 요청만 사용할 수 있습니다." });
  }
  if (!process.env.KAKAO_REST_API_KEY) {
    return res.status(503).json({ error: "장소 검색 서버가 아직 설정되지 않았습니다. KAKAO_REST_API_KEY를 설정해 주세요." });
  }
  if (isRateLimited(getClientKey(req))) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "검색 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." });
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "요청 형식이 올바르지 않습니다." });
    }
  }

  try {
    const input = validateRequest(body);
    const center = input.coordinates || await resolveArea(input.area, process.env.KAKAO_REST_API_KEY);
    const validCenter = Number.isFinite(center.latitude) && center.latitude >= -90 && center.latitude <= 90 &&
      Number.isFinite(center.longitude) && center.longitude >= -180 && center.longitude <= 180;
    if (!validCenter) {
      return res.status(502).json({ error: "지도에서 유효한 검색 위치를 받지 못했습니다." });
    }

    const searches = await Promise.all(input.dishes.map(async dish => {
      const result = await requestKakao("search/keyword.json", {
        query: dish,
        x: center.longitude,
        y: center.latitude,
        radius: 3000,
        sort: "distance",
        size: 10,
        category_group_code: "FD6"
      }, process.env.KAKAO_REST_API_KEY);
      return { dish, documents: result.documents || [] };
    }));

    const placesById = new Map();
    for (const search of searches) {
      for (const document of search.documents) {
        if (document.category_group_code !== "FD6") continue;
        const latitude = Number(document.y);
        const longitude = Number(document.x);
        const id = typeof document.id === "string" ? document.id : "";
        const name = typeof document.place_name === "string" ? document.place_name.trim() : "";
        if (!id || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;

        const distance = distanceBetweenMeters(center, { latitude, longitude });
        if (distance > 3000) continue;

        let place = placesById.get(id);
        if (!place) {
          place = {
            id,
            name: name.slice(0, 120),
            category: typeof document.category_name === "string" ? document.category_name.split(">").slice(-1)[0].trim().slice(0, 80) : "",
            address: typeof document.address_name === "string" ? document.address_name.slice(0, 200) : "",
            roadAddress: typeof document.road_address_name === "string" ? document.road_address_name.slice(0, 200) : "",
            phone: typeof document.phone === "string" ? document.phone.slice(0, 40) : "",
            latitude,
            longitude,
            distance,
            matchingDishes: []
          };
          placesById.set(id, place);
        }
        if (!place.matchingDishes.includes(search.dish)) place.matchingDishes.push(search.dish);
      }
    }

    const places = [...placesById.values()]
      .sort((first, second) => first.distance - second.distance)
      .slice(0, 30);
    return res.status(200).json({
      area: input.area || "현재 위치",
      center,
      places
    });
  } catch (error) {
    if (error.name === "AbortError") {
      return res.status(504).json({ error: "장소 검색 시간이 초과되었습니다. 다시 시도해 주세요." });
    }
    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    console.error("Kakao Local places API failed:", error);
    return res.status(502).json({ error: "주변 음식점을 검색하지 못했습니다. 잠시 후 다시 시도해 주세요." });
  }
};
