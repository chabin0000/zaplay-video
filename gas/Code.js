function doGet() {
  return HtmlService.createHtmlOutputFromFile("Index")
    .setTitle("ZAPLAY VIDEO")
    .addMetaTag("viewport", "width=device-width, initial-scale=1.0");
}
