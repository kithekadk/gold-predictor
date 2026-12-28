# Gold predictor

A web page that forecasts gold, plus a scheduled GitHub job that keeps predicting when the page is closed.

- `index.html`: the page, including the model.
- `scripts/predict.mjs`: reads the model from the page, scores finished predictions and makes new ones.
- `.github/workflows/predict.yml`: runs the script about every 5 minutes and saves to the `data` branch.

## Set up

1. Create a **public** repository and push these files to the `main` branch.
2. **Settings > Pages**: choose **Deploy from a branch**, then `main` and `/ (root)`.
3. **Actions > Predict gold > Run workflow**, for the first run.
4. Open `https://YOUR-NAME.github.io/YOUR-REPO/`.

If the run fails while saving, go to **Settings > Actions > General > Workflow permissions** and choose **Read and write permissions**.

## Reading the results

- **BUY / SELL / WAIT**: a call is made only when the forecast and the trend point the same way. Otherwise it is WAIT, which is saved but not scored.
- **Live**: made before the result was known. This is the fair test.
- **Replayed**: worked out after the result was known, using only prices known at the time. This covers delayed GitHub runs and the 8 days before the first run.
- **History test**: the same model run over past candles.

GitHub can delay or skip scheduled runs, and it switches schedules off in public repositories after 60 days without activity. Re-enable it from the Actions tab.

Candles are PAXG/USDT from Binance's public market data. Range settings were tuned on spot gold data from [sepaulresearch/market-datasets](https://github.com/sepaulresearch/market-datasets) (CC BY-NC 4.0), so keep this non-commercial.

Educational only. It places no trades and is not financial advice.
