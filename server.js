
require("dotenv").config();

const express = require("express");
const axios = require("axios");
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");

const app = express();

// ==========================================
// 1. APP CONFIGURATION
// ==========================================

const PORT = process.env.PORT || 3000;

const SHOPIFY_SHOP = process.env.SHOPIFY_SHOP?.trim();
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID?.trim();
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET?.trim();

const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-10";

app.disable("x-powered-by");

app.use(cors());
app.use(express.json({ limit: "10kb" }));

// Check required environment variables
if (!SHOPIFY_SHOP || !CLIENT_ID || !CLIENT_SECRET) {
  console.error("Missing Shopify environment variables. Check your .env file.");
  process.exit(1);
}

// ==========================================
// 2. SHOPIFY ACCESS TOKEN CACHE
// ==========================================

let accessToken = null;
let tokenExpiresAt = 0;

async function getShopifyToken() {

  // Reuse existing token until 5 minutes before expiry
  if (
    accessToken &&
    Date.now() < tokenExpiresAt - 5 * 60 * 1000
  ) {
    return accessToken;
  }

  try {
    console.log("Generating Shopify access token...");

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

    tokenExpiresAt =
      Date.now() + response.data.expires_in * 1000;

    console.log("Shopify access token generated successfully.");
    console.log("Granted scopes:", response.data.scope);
    console.log(
      "Token expires in:",
      response.data.expires_in,
      "seconds"
    );

    return accessToken;

  } catch (error) {

    accessToken = null;
    tokenExpiresAt = 0;

    console.error(
      "Shopify authentication failed:",
      error.response?.data || error.message
    );

    throw new Error("Shopify authentication failed.");
  }
}

// ==========================================
// 3. SHOPIFY GRAPHQL FUNCTION
// ==========================================

async function shopifyGraphQL(query, variables = {}) {

  const token = await getShopifyToken();

  const response = await axios.post(
    `https://${SHOPIFY_SHOP}/admin/api/${API_VERSION}/graphql.json`,
    {
      query,
      variables
    },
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
// 4. PHONE NUMBER NORMALIZATION
// ==========================================

function normalizePhone(phone) {

  let digits = String(phone || "").replace(/\D/g, "");

  // Convert 10-digit Indian number to 91XXXXXXXXXX
  if (digits.length === 10) {
    digits = "91" + digits;
  }

  return digits;
}

// ==========================================
// 5. ORDER VERIFICATION RATE LIMITER
// ==========================================

const orderVerificationLimiter = rateLimit({

  windowMs: 15 * 60 * 1000,

  limit: 5,

  standardHeaders: true,

  legacyHeaders: false,

  message: {
    success: false,
    message: "Too many attempts. Please try again after 15 minutes."
  }

});

// ==========================================
// 6. VERIFY ORDER API
// Order ID + Registered Mobile Number
// ==========================================

app.post(
  "/api/orders/verify",
  orderVerificationLimiter,
  async (req, res) => {

    try {

      const { orderId, phone } = req.body || {};

      // Both fields are compulsory
      if (!orderId || !phone) {

        return res.status(400).json({
          success: false,
          message: "Order ID and mobile number are both required."
        });

      }

      // Validate order number
      const cleanOrderId = String(orderId)
        .trim()
        .replace(/^#/, "");

      if (!/^\d+$/.test(cleanOrderId)) {

        return res.status(400).json({
          success: false,
          message: "Please enter a valid order ID."
        });

      }

      // Validate phone number
      const enteredPhone = normalizePhone(phone);

      if (!/^\d{10,15}$/.test(enteredPhone)) {

        return res.status(400).json({
          success: false,
          message: "Please enter a valid mobile number."
        });

      }

      // ==========================================
      // SHOPIFY ORDER QUERY
      // Shipping address intentionally excluded.
      // Shopify has not approved address fields yet.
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

      // Fetch order from Shopify
      const data = await shopifyGraphQL(query, {
        search: `name:#${cleanOrderId}`
      });

      const orderEdges = data.orders?.edges || [];

      // Find exact order number
      const order = orderEdges
        .map(edge => edge.node)
        .find(item =>
          String(item.name).replace(/^#/, "") === cleanOrderId
        );

      // Do not reveal whether order exists
      if (!order) {

        return res.status(401).json({
          success: false,
          message: "Order ID or mobile number is incorrect."
        });

      }

      // ==========================================
      // VERIFY REGISTERED CUSTOMER PHONE
      // ==========================================

      const registeredPhone = order.customer?.phone || "";

      const savedPhone = normalizePhone(registeredPhone);

      if (!savedPhone || savedPhone !== enteredPhone) {

        return res.status(401).json({
          success: false,
          message: "Order ID or mobile number is incorrect."
        });

      }

      // ==========================================
      // VERIFICATION SUCCESSFUL
      // ==========================================

      const verifiedOrder = {

        id: order.id,

        orderNumber: order.name,

        createdAt: order.createdAt,

        financialStatus: order.displayFinancialStatus,

        fulfillmentStatus: order.displayFulfillmentStatus,

        customer: order.customer
          ? {
              firstName: order.customer.firstName,
              lastName: order.customer.lastName
            }
          : null,

        lineItems: order.lineItems.edges.map(edge => {

          const item = edge.node;

          return {
            title: item.title,
            sku: item.sku,
            quantity: item.quantity,
            image: item.image,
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

      return res.json({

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

  }
);

// ==========================================
// 7. HEALTH CHECK
// ==========================================

app.get("/", (req, res) => {

  res.json({

    success: true,

    message: "ROOPBELLA Tracking Backend is running."

  });

});

// ==========================================
// 8. SHOPIFY CONNECTION TEST
// Returns shop information only.
// Does not expose customer information.
// ==========================================

app.get("/api/shopify/test", async (req, res) => {

  try {

    const query = `
      query {
        shop {
          name
          myshopifyDomain
        }
      }
    `;

    const data = await shopifyGraphQL(query);

    return res.json({

      success: true,

      message: "Shopify connected successfully.",

      shop: data.shop

    });

  } catch (error) {

    console.error(
      "Shopify connection test error:",
      error.message
    );

    return res.status(500).json({

      success: false,

      message: "Shopify connection failed."

    });

  }

});

// ==========================================
// 9. START SERVER
// ==========================================

app.listen(PORT, () => {

  console.log("----------------------------------");
  console.log("ROOPBELLA TRACKING BACKEND");
  console.log("----------------------------------");
  console.log(`Server running on port ${PORT}`);
  console.log(`Shopify store: ${SHOPIFY_SHOP}`);
  console.log(`API version: ${API_VERSION}`);
  console.log("----------------------------------");

});
