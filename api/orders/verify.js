
const axios = require("axios");

// ==========================================
// 1. CONFIGURATION
// ==========================================

const SHOPIFY_SHOP = process.env.SHOPIFY_SHOP?.trim();
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID?.trim();
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET?.trim();
const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-10";

const ALLOWED_ORIGINS = [
  "https://roopbella.com",
  "https://www.roopbella.com",
  "http://localhost:3000",
  "http://localhost:5173"
];

// ==========================================
// 2. SHOPIFY TOKEN CACHE
// ==========================================

let accessToken = null;
let tokenExpiresAt = 0;

async function getShopifyToken() {
  if (
    accessToken &&
    Date.now() < tokenExpiresAt - 5 * 60 * 1000
  ) {
    return accessToken;
  }

  if (!SHOPIFY_SHOP || !CLIENT_ID || !CLIENT_SECRET) {
    throw new Error("Missing Shopify environment variables.");
  }

  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: "client_credentials"
  });

  const response = await axios.post(
    `https://${SHOPIFY_SHOP}/admin/oauth/access_token`,
    body.toString(),
    {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      timeout: 15000
    }
  );

  accessToken = response.data.access_token;
  tokenExpiresAt = Date.now() + response.data.expires_in * 1000;

  return accessToken;
}

// ==========================================
// 3. SHOPIFY GRAPHQL
// ==========================================

async function shopifyGraphQL(query, variables = {}) {
  const token = await getShopifyToken();

  const response = await axios.post(
    `https://${SHOPIFY_SHOP}/admin/api/${API_VERSION}/graphql.json`,
    { query, variables },
    {
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token
      },
      timeout: 20000
    }
  );

  if (response.data.errors) {
    console.error(
      "Shopify GraphQL errors:",
      JSON.stringify(response.data.errors)
    );

    throw new Error("Shopify GraphQL request failed.");
  }

  return response.data.data;
}

// ==========================================
// 4. PHONE NORMALIZATION
// ==========================================

function normalizePhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");

  // Remove Indian country code for consistent comparison.
  if (digits.length === 12 && digits.startsWith("91")) {
    digits = digits.slice(2);
  }

  // Remove leading zero from Indian mobile numbers.
  if (digits.length === 11 && digits.startsWith("0")) {
    digits = digits.slice(1);
  }

  return digits;
}

// ==========================================
// 5. API HANDLER + CORS
// ==========================================

module.exports = async function handler(req, res) {
  const origin = req.headers.origin;

  // CORS HEADERS
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  // Reject unknown browser origins
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return res.status(403).json({
      success: false,
      message: "Origin not allowed."
    });
  }

  // Browser preflight request
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "Method not allowed."
    });
  }

  try {
    const { orderId, phone } = req.body || {};

    if (!orderId || !phone) {
      return res.status(400).json({
        success: false,
        message: "Order ID and mobile number are both required."
      });
    }

    const cleanOrderId = String(orderId)
      .trim()
      .replace(/^#/, "");

    if (!/^\d+$/.test(cleanOrderId)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid order ID."
      });
    }

    const enteredPhone = normalizePhone(phone);

    if (!/^\d{10}$/.test(enteredPhone)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid mobile number."
      });
    }

    // ==========================================
    // 6. SHOPIFY ORDER QUERY
    // ==========================================

    const query = `
      query($search: String!) {
        orders(first: 2, query: $search) {
          edges {
            node {
              id
              name
              createdAt

              displayFinancialStatus
              displayFulfillmentStatus

              customer {
                firstName
                lastName
                phone
              }

              shippingAddress {
                phone
              }

              billingAddress {
                phone
              }

              lineItems(first: 50) {
                edges {
                  node {
                    title
                    sku
                    quantity

                    image {
                      url
                      altText
                    }

                    originalUnitPriceSet {
                      shopMoney {
                        amount
                        currencyCode
                      }
                    }
                  }
                }
              }

              subtotalPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }

              totalDiscountsSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }

              totalOutstandingSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }

              totalPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }

              fulfillments {
                trackingInfo {
                  company
                  number
                  url
                }
              }
            }
          }
        }
      }
    `;

    const data = await shopifyGraphQL(query, {
      search: `name:#${cleanOrderId}`
    });

    const orderEdges = data.orders?.edges || [];

    const order = orderEdges
      .map(edge => edge.node)
      .find(item =>
        String(item.name).replace(/^#/, "") === cleanOrderId
      );

    if (!order) {
      console.log("Order not found:", cleanOrderId);

      return res.status(401).json({
        success: false,
        message: "Order ID or mobile number is incorrect."
      });
    }

    // ==========================================
    // 7. VERIFY REGISTERED PHONE
    // ==========================================

    const savedPhones = [
      order.customer?.phone,
      order.shippingAddress?.phone,
      order.billingAddress?.phone
    ]
      .filter(Boolean)
      .map(normalizePhone)
      .filter(phoneNumber => /^\d{10}$/.test(phoneNumber));

    const phoneMatches = savedPhones.includes(enteredPhone);

    if (!phoneMatches) {
      console.log("Phone verification failed:", {
        orderNumber: order.name,
        customerPhoneAvailable: Boolean(order.customer?.phone),
        shippingPhoneAvailable: Boolean(order.shippingAddress?.phone),
        billingPhoneAvailable: Boolean(order.billingAddress?.phone)
      });

      return res.status(401).json({
        success: false,
        message: "Order ID or mobile number is incorrect."
      });
    }

    // ==========================================
    // 8. PREPARE VERIFIED ORDER
    // ==========================================

    const verifiedOrder = {
      id: order.id,
      orderNumber: order.name,
      createdAt: order.createdAt,

      financialStatus: order.displayFinancialStatus,
      fulfillmentStatus: order.displayFulfillmentStatus,

      // ACTUAL UNPAID AMOUNT FROM SHOPIFY
      totalOutstanding: order.totalOutstandingSet?.shopMoney
        ? {
            amount: order.totalOutstandingSet.shopMoney.amount,
            currencyCode: order.totalOutstandingSet.shopMoney.currencyCode
          }
        : null,

      customer: order.customer
        ? {
            firstName: order.customer.firstName,
            lastName: order.customer.lastName
          }
        : null,

      lineItems: (order.lineItems?.edges || []).map(edge => {
        const item = edge.node;

        return {
          title: item.title,
          sku: item.sku,
          quantity: item.quantity,
          image: item.image?.url || null,
          unitPrice: item.originalUnitPriceSet?.shopMoney || null
        };
      }),

      subtotal: order.subtotalPriceSet?.shopMoney || null,
      discounts: order.totalDiscountsSet?.shopMoney || null,
      total: order.totalPriceSet?.shopMoney || null,

      fulfillments: (order.fulfillments || []).map(fulfillment => ({
        trackingInfo: (fulfillment.trackingInfo || []).map(tracking => ({
          company: tracking.company,
          number: tracking.number,
          url: tracking.url
        }))
      }))
    };

    // ==========================================
    // 9. SUCCESS RESPONSE
    // ==========================================

    return res.status(200).json({
      success: true,
      verified: true,
      message: "Order verified successfully.",
      order: verifiedOrder
    });

  } catch (error) {
    console.error(
      "Order verification error:",
      error.response?.data || error.message
    );

    return res.status(500).json({
      success: false,
      message: "Unable to verify order. Please try again."
    });
  }
};
