const PRO_API = 'https://pro-api.llama.fi';
const SUBSCRIBE_URL = 'https://defillama.com/subscription?utm_source=api-402';

const paidRoute = (replacement) => (req, res) => {
  const proUrl = `${PRO_API}${replacement.replace('{pool}', encodeURIComponent(req.params.pool))}`;
  res
    .set({ 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
    .status(402)
    .json({
      status: 402,
      title: 'This endpoint is only available on the DefiLlama Pro API',
      detail: `This data is served by ${proUrl} with your API key in the x-api-key header. API keys come with the DefiLlama API plan: ${SUBSCRIBE_URL}`,
      pro_url: proUrl,
      auth: { header: 'x-api-key' },
      subscribe_url: SUBSCRIBE_URL,
      docs: 'https://api-docs.defillama.com/llms-pro.txt',
      retryable: false,
    });
};

module.exports = paidRoute;
