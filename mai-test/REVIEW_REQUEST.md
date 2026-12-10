Revise de forma independente um pull request do repositório público https://github.com/solrenning-llc/marktmorgen.

PR: #5032
Versão exata a revisar (commit): 50ee352c9c02ab952c7f5c1e3400fd85294dac0d

Você tem ferramentas só de leitura (view, glob, grep) sobre o repositório inteiro nessa versão, que é a pasta atual. Use-as: abra o código em volta de cada mudança, quem chama e quem é chamado (inclusive as funções chamadas pelo código mudado, até o fim), os testes, e as regras do AGENTS.md que se aplicam. Não pare antes de conferir cada caminho de custo, de dados e de segurança tocado pelo diff.
Procure defeitos reais: erro de lógica, caso não tratado, custo ou limite errado (conte cada comando no pior caso, com dados reais de cada tipo), problema de segurança ou de apagamento de dados, teste que não consegue falhar, texto ao usuário diferente do que o código faz, comentário que contradiz o código, regra do AGENTS.md descumprida.

Regra: se alguma coisa que o diff toca ficou sem conferir, o veredito é CONFERIR, nunca READY.

Responda em português, neste formato:
1. Veredito: READY (sem achados), CHANGES ou CONFERIR.
2. Cada achado com: gravidade (GRAVE, ALTO, MÉDIO, LEVE ou MÍNIMO), arquivo e linha, o cenário concreto em que dá errado e a correção.
3. O que você conferiu e o que não conseguiu conferir.

===== DIFF DO PR =====
diff --git a/docs/hmrc-exchange-rates/monthly_csv_2026-11.csv b/docs/hmrc-exchange-rates/monthly_csv_2026-11.csv
new file mode 100644
index 0000000000..b1efd14c26
--- /dev/null
+++ b/docs/hmrc-exchange-rates/monthly_csv_2026-11.csv
@@ -0,0 +1,164 @@
+Country/Territories,Currency,Currency Code,Currency Units per £1,Start date,End date
+Abu Dhabi,Dirham,AED,4.9198,01/11/2026,30/11/2026
+Albania,Lek,ALL,108.2791,01/11/2026,30/11/2026
+Algeria,Dinar,DZD,180.3991,01/11/2026,30/11/2026
+Angola,Readj Kwanza,AOA,1228.7804,01/11/2026,30/11/2026
+Antigua,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+Argentina,Peso,ARS,2042.4960,01/11/2026,30/11/2026
+Armenia,Dram,AMD,484.2107,01/11/2026,30/11/2026
+Aruba,Florin,AWG,2.3979,01/11/2026,30/11/2026
+Australia,Dollar,AUD,1.9052,01/11/2026,30/11/2026
+Azerbaijan,New Manat,AZN,2.2774,01/11/2026,30/11/2026
+Bahamas,Dollar,BSD,1.3396,01/11/2026,30/11/2026
+Bahrain,Dinar,BHD,0.5037,01/11/2026,30/11/2026
+Bangladesh,Taka,BDT,165.9253,01/11/2026,30/11/2026
+Barbados,Dollar,BBD,2.6793,01/11/2026,30/11/2026
+Belarus,Rouble,BYN,3.9791,01/11/2026,30/11/2026
+Belize,Dollar,BZD,2.7025,01/11/2026,30/11/2026
+Benin,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Bermuda,Dollar (US),BMD,1.3396,01/11/2026,30/11/2026
+Bhutan,Ngultrum,BTN,126.5099,01/11/2026,30/11/2026
+Bolivia,Boliviano,BOB,15.7072,01/11/2026,30/11/2026
+Bosnia- Herzegovinia,Marka,BAM,2.3332,01/11/2026,30/11/2026
+Botswana,Pula,BWP,18.3057,01/11/2026,30/11/2026
+Brazil,Real,BRL,6.7300,01/11/2026,30/11/2026
+Brunei,Dollar,BND,1.7112,01/11/2026,30/11/2026
+Burkina Faso,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Burundi,Franc,BIF,4020.2652,01/11/2026,30/11/2026
+Cambodia,Riel,KHR,5445.6513,01/11/2026,30/11/2026
+Cameroon Republic,CFA Franc,XAF,782.5263,01/11/2026,30/11/2026
+Canada,Dollar,CAD,1.8822,01/11/2026,30/11/2026
+Cape Verde Islands,Escudo,CVE,131.5470,01/11/2026,30/11/2026
+Cayman Islands,Dollar,KYD,1.1134,01/11/2026,30/11/2026
+Central African Republic,CFA Franc,XAF,782.5263,01/11/2026,30/11/2026
+Chad,CFA Franc,XAF,782.5263,01/11/2026,30/11/2026
+Chile,Peso,CLP,1306.7219,01/11/2026,30/11/2026
+China,Yuan,CNY,8.9444,01/11/2026,30/11/2026
+Colombia,Peso,COP,4252.0589,01/11/2026,30/11/2026
+Comoros,Franc,KMF,586.8947,01/11/2026,30/11/2026
+Congo (Brazaville),CFA Franc,XAF,782.5263,01/11/2026,30/11/2026
+Congo (DemRep),Congo Fr,CDF,3095.8374,01/11/2026,30/11/2026
+Costa Rica,Colon,CRC,609.9326,01/11/2026,30/11/2026
+Cote d'Ivoire,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Cuba,Peso,CUP,32.0555,01/11/2026,30/11/2026
+Czech Republic,Koruna,CZK,28.9442,01/11/2026,30/11/2026
+Denmark,Krone,DKK,8.9172,01/11/2026,30/11/2026
+Djibouti,Franc,DJF,238.5688,01/11/2026,30/11/2026
+Dominica,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+Dominican Republic,Peso,DOP,82.2004,01/11/2026,30/11/2026
+Dubai,Dirham,AED,4.9198,01/11/2026,30/11/2026
+Egypt,Pound,EGP,72.8525,01/11/2026,30/11/2026
+El Salvador,Colon,SVC,11.7218,01/11/2026,30/11/2026
+Equatorial Guinea,CFA Franc,XAF,782.5263,01/11/2026,30/11/2026
+Eritrea,Nakfa,ERN,20.0945,01/11/2026,30/11/2026
+Eswatini,Lilangeni,SZL,21.9941,01/11/2026,30/11/2026
+Ethiopia,Birr,ETB,215.8918,01/11/2026,30/11/2026
+Eurozone,Euro,EUR,1.1930,01/11/2026,30/11/2026
+Fiji Islands,Dollar,FJD,3.0192,01/11/2026,30/11/2026
+Fr. Polynesia,CFP Franc,XPF,142.3572,01/11/2026,30/11/2026
+Gabon,CFA Franc,XAF,782.5263,01/11/2026,30/11/2026
+Gambia,Dalasi,GMD,99.9412,01/11/2026,30/11/2026
+Georgia,Lari,GEL,3.4777,01/11/2026,30/11/2026
+Ghana,Cedi,GHS,15.5800,01/11/2026,30/11/2026
+Grenada,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+Guatemala,Quetzal,GTQ,10.2387,01/11/2026,30/11/2026
+Guinea Bissau,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Guinea Republic,Franc,GNF,11858.6876,01/11/2026,30/11/2026
+Guyana,Dollar,GYD,280.0245,01/11/2026,30/11/2026
+Haiti,Gourde,HTG,178.0696,01/11/2026,30/11/2026
+Honduras,Lempira,HNL,35.9634,01/11/2026,30/11/2026
+Hong Kong,Dollar,HKD,10.5124,01/11/2026,30/11/2026
+Hungary,Forint,HUF,435.4303,01/11/2026,30/11/2026
+Iceland,Krona,ISK,162.4896,01/11/2026,30/11/2026
+India,Rupee,INR,126.5099,01/11/2026,30/11/2026
+Indonesia,Rupiah,IDR,24172.5911,01/11/2026,30/11/2026
+Iraq,Dinar,IQD,2026.6085,01/11/2026,30/11/2026
+Israel,Shekel,ILS,4.1420,01/11/2026,30/11/2026
+Jamaica,Dollar,JMD,211.9767,01/11/2026,30/11/2026
+Japan,Yen,JPY,211.5223,01/11/2026,30/11/2026
+Jordan,Dinar,JOD,0.9498,01/11/2026,30/11/2026
+Kazakhstan,Tenge,KZT,600.2646,01/11/2026,30/11/2026
+Kenya,Schilling,KES,173.9540,01/11/2026,30/11/2026
+Kuwait,Dinar,KWD,0.4155,01/11/2026,30/11/2026
+Kyrgyz Republic,Som,KGS,117.1661,01/11/2026,30/11/2026
+Lao People's Dem Rep,Kip,LAK,29922.6113,01/11/2026,30/11/2026
+Lebanon,Pound,LBP,120668.6761,01/11/2026,30/11/2026
+Lesotho,Loti,LSL,21.9941,01/11/2026,30/11/2026
+Liberia,Dollar,LRD,228.5214,01/11/2026,30/11/2026
+Libya,Dinar,LYD,8.5902,01/11/2026,30/11/2026
+Macao,Pataca,MOP,10.8278,01/11/2026,30/11/2026
+Macedonia,Denar,MKD,73.5122,01/11/2026,30/11/2026
+Madagascar,Malagasy Ariary,MGA,6056.0728,01/11/2026,30/11/2026
+Malawi,Kwacha,MWK,2322.2179,01/11/2026,30/11/2026
+Malaysia,Ringgit,MYR,5.4670,01/11/2026,30/11/2026
+Maldive Islands,Rufiyaa,MVR,20.7108,01/11/2026,30/11/2026
+Mali Republic,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Mauritania,Ouguiya,MRU,53.6705,01/11/2026,30/11/2026
+Mauritius,Rupee,MUR,63.3652,01/11/2026,30/11/2026
+Mexico,Mexican Peso,MXN,24.7810,01/11/2026,30/11/2026
+Moldova,Leu,MDL,23.9690,01/11/2026,30/11/2026
+Mongolia,Tugrik,MNT,4818.7909,01/11/2026,30/11/2026
+Montserrat,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+Morocco,Dirham,MAD,13.1013,01/11/2026,30/11/2026
+Mozambique,Metical,MZN,85.1517,01/11/2026,30/11/2026
+Myanmar,Kyat,MMK,2813.4953,01/11/2026,30/11/2026
+Nepal,Rupee,NPR,202.5108,01/11/2026,30/11/2026
+New Caledonia,CFP Franc,XPF,142.3572,01/11/2026,30/11/2026
+New Zealand,Dollar,NZD,2.3544,01/11/2026,30/11/2026
+Nicaragua,Gold Cordoba,NIO,49.2957,01/11/2026,30/11/2026
+Niger Republic,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Nigeria,Naira,NGN,1785.8339,01/11/2026,30/11/2026
+Norway,Norwegian Krone,NOK,12.5386,01/11/2026,30/11/2026
+Oman,Rial,OMR,0.5158,01/11/2026,30/11/2026
+Pakistan,Rupee,PKR,370.9987,01/11/2026,30/11/2026
+Panama,Balboa,PAB,1.3396,01/11/2026,30/11/2026
+Papua New Guinea,Kina,PGK,5.8245,01/11/2026,30/11/2026
+Paraguay,Guarani,PYG,7665.1240,01/11/2026,30/11/2026
+Peru,New Sol,PEN,4.5931,01/11/2026,30/11/2026
+Philippines,Peso,PHP,84.8239,01/11/2026,30/11/2026
+Poland,Zloty,PLN,5.2056,01/11/2026,30/11/2026
+Qatar,Riyal,QAR,4.8763,01/11/2026,30/11/2026
+Romania,New Leu,RON,6.3666,01/11/2026,30/11/2026
+Russia,Rouble,RUB,109.8155,01/11/2026,30/11/2026
+Rwanda,Franc,RWF,1976.5423,01/11/2026,30/11/2026
+Saudi Arabia,Riyal,SAR,5.0236,01/11/2026,30/11/2026
+Senegal,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Serbia,Dinar,RSD,140.1457,01/11/2026,30/11/2026
+Seychelles,Rupee,SCR,19.7297,01/11/2026,30/11/2026
+Sierra Leone,Leone,SLE,30.7446,01/11/2026,30/11/2026
+Singapore,Dollar,SGD,1.7112,01/11/2026,30/11/2026
+Soloman Islands,Dollar,SBD,10.8166,01/11/2026,30/11/2026
+Somali Republic,Schilling,SOS,765.5539,01/11/2026,30/11/2026
+South Africa,Rand,ZAR,21.9941,01/11/2026,30/11/2026
+South Korea,Won,KRW,1776.2796,01/11/2026,30/11/2026
+Sri Lanka,Rupee,LKR,444.4631,01/11/2026,30/11/2026
+St Christopher & Anguilla,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+St Lucia,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+St Vincent,E Caribbean Dollar,XCD,3.6302,01/11/2026,30/11/2026
+Sudan Republic,Pound,SDG,804.0770,01/11/2026,30/11/2026
+Surinam,Dollar,SRD,50.4306,01/11/2026,30/11/2026
+Sweden,Krona,SEK,13.2475,01/11/2026,30/11/2026
+Switzerland,Franc,CHF,1.1046,01/11/2026,30/11/2026
+Taiwan,Dollar,TWD,43.3869,01/11/2026,30/11/2026
+Tanzania,Schilling,TZS,3541.8925,01/11/2026,30/11/2026
+Thailand,Baht,THB,45.0000,01/11/2026,30/11/2026
+Togo Republic,CFA Franc,XOF,782.5263,01/11/2026,30/11/2026
+Tonga Islands,Pa'anga (AUS),TOP,3.1752,01/11/2026,30/11/2026
+Trinidad/Tobago,Dollar,TTD,9.0902,01/11/2026,30/11/2026
+Tunisia,Dinar,TND,4.0130,01/11/2026,30/11/2026
+Turkey,Turkish  Lira,TRY,66.4404,01/11/2026,30/11/2026
+Turkmenistan,New Manat,TMT,4.7008,01/11/2026,30/11/2026
+UAE,Dirham,AED,4.9198,01/11/2026,30/11/2026
+USA,Dollar,USD,1.3396,01/11/2026,30/11/2026
+Uganda,Schilling,UGX,5613.6799,01/11/2026,30/11/2026
+Ukraine,Hryvnia,UAH,60.3056,01/11/2026,30/11/2026
+Uruguay,Peso,UYU,53.8201,01/11/2026,30/11/2026
+Uzbekistan,Sum,UZS,16079.4764,01/11/2026,30/11/2026
+Vanuatu,Vatu,VUV,159.2316,01/11/2026,30/11/2026
+Venezuela,Venezuelan Bolivar,VES,1178.8935,01/11/2026,30/11/2026
+Vietnam,Dong,VND,34642.9942,01/11/2026,30/11/2026
+Wallis & Futuna Islands,CFP Franc,XPF,142.3572,01/11/2026,30/11/2026
+Western Samoa,Tala,WST,3.7171,01/11/2026,30/11/2026
+Yemen (Rep of),Rial,YER,316.2880,01/11/2026,30/11/2026
+Zambia,Kwacha,ZMW,26.9678,01/11/2026,30/11/2026
+Zimbabwe,Zimbabwe Gold,ZWG,35.9061,01/11/2026,30/11/2026
diff --git a/docs/hmrc-exchange-rates/monthly_csv_2026-12.csv b/docs/hmrc-exchange-rates/monthly_csv_2026-12.csv
new file mode 100644
index 0000000000..e942be166d
--- /dev/null
+++ b/docs/hmrc-exchange-rates/monthly_csv_2026-12.csv
@@ -0,0 +1,164 @@
+Country/Territories,Currency,Currency Code,Currency Units per £1,Start date,End date
+Abu Dhabi,Dirham,AED,4.8322,01/12/2026,31/12/2026
+Albania,Lek,ALL,108.2201,01/12/2026,31/12/2026
+Algeria,Dinar,DZD,180.5401,01/12/2026,31/12/2026
+Angola,Readj Kwanza,AOA,1205.8192,01/12/2026,31/12/2026
+Antigua,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+Argentina,Peso,ARS,2042.3230,01/12/2026,31/12/2026
+Armenia,Dram,AMD,471.0061,01/12/2026,31/12/2026
+Aruba,Florin,AWG,2.3553,01/12/2026,31/12/2026
+Australia,Dollar,AUD,1.9556,01/12/2026,31/12/2026
+Azerbaijan,New Manat,AZN,2.2368,01/12/2026,31/12/2026
+Bahamas,Dollar,BSD,1.3158,01/12/2026,31/12/2026
+Bahrain,Dinar,BHD,0.4947,01/12/2026,31/12/2026
+Bangladesh,Taka,BDT,164.2003,01/12/2026,31/12/2026
+Barbados,Dollar,BBD,2.6316,01/12/2026,31/12/2026
+Belarus,Rouble,BYN,3.9469,01/12/2026,31/12/2026
+Belize,Dollar,BZD,2.6482,01/12/2026,31/12/2026
+Benin,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Bermuda,Dollar (US),BMD,1.3158,01/12/2026,31/12/2026
+Bhutan,Ngultrum,BTN,122.8959,01/12/2026,31/12/2026
+Bolivia,Boliviano,BOB,15.3744,01/12/2026,31/12/2026
+Bosnia- Herzegovinia,Marka,BAM,2.3476,01/12/2026,31/12/2026
+Botswana,Pula,BWP,18.5103,01/12/2026,31/12/2026
+Brazil,Real,BRL,7.6162,01/12/2026,31/12/2026
+Brunei,Dollar,BND,1.6972,01/12/2026,31/12/2026
+Burkina Faso,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Burundi,Franc,BIF,3955.0584,01/12/2026,31/12/2026
+Cambodia,Riel,KHR,5365.5227,01/12/2026,31/12/2026
+Cameroon Republic,CFA Franc,XAF,787.3573,01/12/2026,31/12/2026
+Canada,Dollar,CAD,1.8828,01/12/2026,31/12/2026
+Cape Verde Islands,Escudo,CVE,132.3591,01/12/2026,31/12/2026
+Cayman Islands,Dollar,KYD,1.0943,01/12/2026,31/12/2026
+Central African Republic,CFA Franc,XAF,787.3573,01/12/2026,31/12/2026
+Chad,CFA Franc,XAF,787.3573,01/12/2026,31/12/2026
+Chile,Peso,CLP,1316.7627,01/12/2026,31/12/2026
+China,Yuan,CNY,8.7714,01/12/2026,31/12/2026
+Colombia,Peso,COP,4350.8901,01/12/2026,31/12/2026
+Comoros,Franc,KMF,590.5179,01/12/2026,31/12/2026
+Congo (Brazaville),CFA Franc,XAF,787.3573,01/12/2026,31/12/2026
+Congo (DemRep),Congo Fr,CDF,3049.9282,01/12/2026,31/12/2026
+Costa Rica,Colon,CRC,585.7517,01/12/2026,31/12/2026
+Cote d'Ivoire,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Cuba,Peso,CUP,31.5631,01/12/2026,31/12/2026
+Czech Republic,Koruna,CZK,29.2872,01/12/2026,31/12/2026
+Denmark,Krone,DKK,8.9719,01/12/2026,31/12/2026
+Djibouti,Franc,DJF,234.2279,01/12/2026,31/12/2026
+Dominica,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+Dominican Republic,Peso,DOP,79.6246,01/12/2026,31/12/2026
+Dubai,Dirham,AED,4.8322,01/12/2026,31/12/2026
+Egypt,Pound,EGP,70.8210,01/12/2026,31/12/2026
+El Salvador,Colon,SVC,11.5132,01/12/2026,31/12/2026
+Equatorial Guinea,CFA Franc,XAF,787.3573,01/12/2026,31/12/2026
+Eritrea,Nakfa,ERN,19.7369,01/12/2026,31/12/2026
+Eswatini,Lilangeni,SZL,22.6158,01/12/2026,31/12/2026
+Ethiopia,Birr,ETB,215.9121,01/12/2026,31/12/2026
+Eurozone,Euro,EUR,1.2003,01/12/2026,31/12/2026
+Fiji Islands,Dollar,FJD,3.0235,01/12/2026,31/12/2026
+Fr. Polynesia,CFP Franc,XPF,143.2361,01/12/2026,31/12/2026
+Gabon,CFA Franc,XAF,787.3573,01/12/2026,31/12/2026
+Gambia,Dalasi,GMD,97.8240,01/12/2026,31/12/2026
+Georgia,Lari,GEL,3.4098,01/12/2026,31/12/2026
+Ghana,Cedi,GHS,15.4584,01/12/2026,31/12/2026
+Grenada,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+Guatemala,Quetzal,GTQ,10.0531,01/12/2026,31/12/2026
+Guinea Bissau,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Guinea Republic,Franc,GNF,11665.3199,01/12/2026,31/12/2026
+Guyana,Dollar,GYD,275.0494,01/12/2026,31/12/2026
+Haiti,Gourde,HTG,172.3368,01/12/2026,31/12/2026
+Honduras,Lempira,HNL,35.3602,01/12/2026,31/12/2026
+Hong Kong,Dollar,HKD,10.3241,01/12/2026,31/12/2026
+Hungary,Forint,HUF,442.0615,01/12/2026,31/12/2026
+Iceland,Krona,ISK,164.4451,01/12/2026,31/12/2026
+India,Rupee,INR,122.8959,01/12/2026,31/12/2026
+Indonesia,Rupiah,IDR,24011.7392,01/12/2026,31/12/2026
+Iraq,Dinar,IQD,1994.6089,01/12/2026,31/12/2026
+Israel,Shekel,ILS,4.2887,01/12/2026,31/12/2026
+Jamaica,Dollar,JMD,208.9250,01/12/2026,31/12/2026
+Japan,Yen,JPY,209.7266,01/12/2026,31/12/2026
+Jordan,Dinar,JOD,0.9329,01/12/2026,31/12/2026
+Kazakhstan,Tenge,KZT,585.1405,01/12/2026,31/12/2026
+Kenya,Schilling,KES,171.0950,01/12/2026,31/12/2026
+Kuwait,Dinar,KWD,0.4102,01/12/2026,31/12/2026
+Kyrgyz Republic,Som,KGS,115.0785,01/12/2026,31/12/2026
+Lao People's Dem Rep,Kip,LAK,29635.6217,01/12/2026,31/12/2026
+Lebanon,Pound,LBP,117981.5387,01/12/2026,31/12/2026
+Lesotho,Loti,LSL,22.6158,01/12/2026,31/12/2026
+Liberia,Dollar,LRD,220.9861,01/12/2026,31/12/2026
+Libya,Dinar,LYD,8.5006,01/12/2026,31/12/2026
+Macao,Pataca,MOP,10.6338,01/12/2026,31/12/2026
+Macedonia,Denar,MKD,73.8088,01/12/2026,31/12/2026
+Madagascar,Malagasy Ariary,MGA,5976.9777,01/12/2026,31/12/2026
+Malawi,Kwacha,MWK,2281.0017,01/12/2026,31/12/2026
+Malaysia,Ringgit,MYR,5.4170,01/12/2026,31/12/2026
+Maldive Islands,Rufiyaa,MVR,20.3112,01/12/2026,31/12/2026
+Mali Republic,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Mauritania,Ouguiya,MRU,53.3386,01/12/2026,31/12/2026
+Mauritius,Rupee,MUR,62.1755,01/12/2026,31/12/2026
+Mexico,Mexican Peso,MXN,24.3911,01/12/2026,31/12/2026
+Moldova,Leu,MDL,24.0745,01/12/2026,31/12/2026
+Mongolia,Tugrik,MNT,4745.7620,01/12/2026,31/12/2026
+Montserrat,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+Morocco,Dirham,MAD,13.1191,01/12/2026,31/12/2026
+Mozambique,Metical,MZN,84.0461,01/12/2026,31/12/2026
+Myanmar,Kyat,MMK,2762.5749,01/12/2026,31/12/2026
+Nepal,Rupee,NPR,196.7257,01/12/2026,31/12/2026
+New Caledonia,CFP Franc,XPF,143.2361,01/12/2026,31/12/2026
+New Zealand,Dollar,NZD,2.3947,01/12/2026,31/12/2026
+Nicaragua,Gold Cordoba,NIO,48.4086,01/12/2026,31/12/2026
+Niger Republic,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Nigeria,Naira,NGN,1776.8402,01/12/2026,31/12/2026
+Norway,Norwegian Krone,NOK,12.7389,01/12/2026,31/12/2026
+Oman,Rial,OMR,0.5063,01/12/2026,31/12/2026
+Pakistan,Rupee,PKR,363.6878,01/12/2026,31/12/2026
+Panama,Balboa,PAB,1.3158,01/12/2026,31/12/2026
+Papua New Guinea,Kina,PGK,5.9180,01/12/2026,31/12/2026
+Paraguay,Guarani,PYG,8189.8712,01/12/2026,31/12/2026
+Peru,New Sol,PEN,4.4921,01/12/2026,31/12/2026
+Philippines,Peso,PHP,83.7886,01/12/2026,31/12/2026
+Poland,Zloty,PLN,5.2978,01/12/2026,31/12/2026
+Qatar,Riyal,QAR,4.7895,01/12/2026,31/12/2026
+Romania,New Leu,RON,6.4180,01/12/2026,31/12/2026
+Russia,Rouble,RUB,108.2579,01/12/2026,31/12/2026
+Rwanda,Franc,RWF,1945.7689,01/12/2026,31/12/2026
+Saudi Arabia,Riyal,SAR,4.9342,01/12/2026,31/12/2026
+Senegal,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Serbia,Dinar,RSD,141.1862,01/12/2026,31/12/2026
+Seychelles,Rupee,SCR,18.4918,01/12/2026,31/12/2026
+Sierra Leone,Leone,SLE,30.2302,01/12/2026,31/12/2026
+Singapore,Dollar,SGD,1.6972,01/12/2026,31/12/2026
+Soloman Islands,Dollar,SBD,10.6856,01/12/2026,31/12/2026
+Somali Republic,Schilling,SOS,750.0571,01/12/2026,31/12/2026
+South Africa,Rand,ZAR,22.6158,01/12/2026,31/12/2026
+South Korea,Won,KRW,1753.4493,01/12/2026,31/12/2026
+Sri Lanka,Rupee,LKR,437.7586,01/12/2026,31/12/2026
+St Christopher & Anguilla,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+St Lucia,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+St Vincent,E Caribbean Dollar,XCD,3.5623,01/12/2026,31/12/2026
+Sudan Republic,Pound,SDG,789.7221,01/12/2026,31/12/2026
+Surinam,Dollar,SRD,49.3246,01/12/2026,31/12/2026
+Sweden,Krona,SEK,13.3671,01/12/2026,31/12/2026
+Switzerland,Franc,CHF,1.1090,01/12/2026,31/12/2026
+Taiwan,Dollar,TWD,43.3537,01/12/2026,31/12/2026
+Tanzania,Schilling,TZS,3489.1633,01/12/2026,31/12/2026
+Thailand,Baht,THB,44.6964,01/12/2026,31/12/2026
+Togo Republic,CFA Franc,XOF,787.3573,01/12/2026,31/12/2026
+Tonga Islands,Pa'anga (AUS),TOP,3.1690,01/12/2026,31/12/2026
+Trinidad/Tobago,Dollar,TTD,8.9170,01/12/2026,31/12/2026
+Tunisia,Dinar,TND,4.0183,01/12/2026,31/12/2026
+Turkey,Turkish  Lira,TRY,66.3625,01/12/2026,31/12/2026
+Turkmenistan,New Manat,TMT,4.6040,01/12/2026,31/12/2026
+UAE,Dirham,AED,4.8322,01/12/2026,31/12/2026
+USA,Dollar,USD,1.3158,01/12/2026,31/12/2026
+Uganda,Schilling,UGX,5493.6973,01/12/2026,31/12/2026
+Ukraine,Hryvnia,UAH,59.5303,01/12/2026,31/12/2026
+Uruguay,Peso,UYU,53.4336,01/12/2026,31/12/2026
+Uzbekistan,Sum,UZS,15808.7772,01/12/2026,31/12/2026
+Vanuatu,Vatu,VUV,159.1425,01/12/2026,31/12/2026
+Venezuela,Venezuelan Bolivar,VES,1204.7480,01/12/2026,31/12/2026
+Vietnam,Dong,VND,33814.8693,01/12/2026,31/12/2026
+Wallis & Futuna Islands,CFP Franc,XPF,143.2361,01/12/2026,31/12/2026
+Western Samoa,Tala,WST,3.7148,01/12/2026,31/12/2026
+Yemen (Rep of),Rial,YER,311.2247,01/12/2026,31/12/2026
+Zambia,Kwacha,ZMW,27.1451,01/12/2026,31/12/2026
+Zimbabwe,Zimbabwe Gold,ZWG,35.2586,01/12/2026,31/12/2026
diff --git a/docs/reservations/claude4.md b/docs/reservations/claude4.md
index 187b025b9f..14d619457c 100644
--- a/docs/reservations/claude4.md
+++ b/docs/reservations/claude4.md
@@ -19,3 +19,4 @@ Only Claude 4 edits this file (owner decision 04/11/2026, inbox C4-1). Add a row
 | Claude 4 (nuvem 01S9eVA5BC) | 789 [IV1] step 3, unit 4: EU VAT collected only for a product explicitly classified as not an e-publication; unclassified or e-publication refuses (owner's order; CLAIMED 7056416535; nothing opens) | claude4/iv1-eu-publication-class | `lib/eu-vat-collect.ts` (the EU branch of euSaleGate only), `lib/eu-vat-amount.ts` (the header comment only), `tests/eu-vat-collect-card.test.ts` | 21/11/2026 00h12 |
 | Claude 4 (nuvem 01S9eVA5BC) | 789 [IV1] step 3, unit 5a: the per-product e-publication answer stored on the product and read per product and bundle member at checkout; no studio control yet (owner's order; CLAIMED 7057314464; nothing opens) | claude4/iv1-publication-field | `lib/catalog.ts` (the publication field, parseProduct and listingOf lines only), `lib/store.ts` (setProductPublication only), `app/api/store/publication/route.ts`, `lib/eu-vat-supply.ts` (the type field only), `lib/eu-vat-collect.ts`, `lib/agent-coverage.ts` (one row), `docs/accessibility-inventory.json` (regenerated), `tests/publication-field.test.ts` | 21/11/2026 01h40 |
 | Claude 4 (nuvem 01S9eVA5BC) | 789 [IV1] step 3, unit 5b: the studio choice for the per-product e-publication answer, shown only while EU or UK VAT can be collected, stacked on 5a (owner's order; nothing opens) | claude4/iv1-publication-ui | `components/publication-choice.tsx`, `components/product-editor.tsx` (one import and one mount line only), `docs/accessibility-inventory.json` (regenerated), `tests/publication-choice.test.ts` | 21/11/2026 01h57 |
+| Claude 4 (nuvem 01S9eVA5BC) | 789 [IV1] step 3, unit 7: a UK sale in another currency collected only with HMRC's period rate for its month (table empty until the rates are read), its sterling VAT kept on the payment, the cost's FX allowance read in the return's currency (coordinator 21/11/2026 12:24 UTC, option b; nothing opens) | claude4/iv1-uk-hmrc-sterling | `lib/hmrc-period-rates.ts`, `lib/eu-vat-collect.ts` (ukVat, the UK branch of collectOn and the header only), `lib/eu-vat-collection-cost.ts` (the return currency only), `tests/uk-vat-other-currency.test.ts`, `docs/hmrc-exchange-rates/monthly_csv_2026-11.csv`, `docs/hmrc-exchange-rates/monthly_csv_2026-12.csv`, `tests/hmrc-period-rates-source.test.ts`, `tests/uk-vat-collect-card.test.ts` and `tests/eu-vat-collect-cart.test.ts` (their "no sterling rate" case only) | 21/11/2026 14h50 |
diff --git a/lib/eu-vat-collect.ts b/lib/eu-vat-collect.ts
index be83814fc6..23c7ae3789 100644
--- a/lib/eu-vat-collect.ts
+++ b/lib/eu-vat-collect.ts
@@ -34,8 +34,10 @@
  * line's real amount, marked `uk_vat`, never `eu_vat`, so neither return reads the other's sale. Two more unknowns
  * refuse, never collect zero: whether the product is an e-publication (zero-rated in the UK; since unit 5a the
  * creator's own answer on each product, lib/catalog.ts Product.publication, read by notAPublication), and the sterling
- * rate of a sale in another currency (HMRC's rate at the time of the supply, VAT Notice 700, 7.6, is not read here),
- * so only a sale in pounds can collect.
+ * rate of a sale in another currency (VAT Notice 700, 7.6). Since unit 7 that rate is HMRC's period rate for the
+ * supply's month (lib/hmrc-period-rates.ts): with a row, a sale in another store currency written in hundredths is
+ * collected at 20% in its own currency and its sterling VAT kept as `uk_vat_gbp`; the table is empty until HMRC's rates
+ * are read, so today only a sale in pounds can collect.
  */
 import { EU_UK_REFUSED, consumerGate } from "@/lib/eu-vat-gate";
 import { type EuSupplyFields, euSupplyOf } from "@/lib/eu-vat-supply";
@@ -45,7 +47,9 @@ import { EU_VAT_RATES, type EuVatRate, type VatOnTop, vatOnTop } from "@/lib/eu-
 import { applyEuVatLines } from "@/lib/eu-vat-lines";
 import { euVatCollectionCostCents } from "@/lib/eu-vat-collection-cost";
 import { recordedTreatment } from "@/lib/deemed-supplier";
-import { UK_VAT_RATE_VALID_UNTIL, ukCheckout, ukVatOnTop } from "@/lib/uk-vat";
+import { UK_VAT_RATE_VALID_UNTIL, toPence, ukCheckout, ukVatOnTop } from "@/lib/uk-vat";
+import { HMRC_PERIOD_RATES, type HmrcPeriodRate, hmrcPeriodRate } from "@/lib/hmrc-period-rates";
+import { decimalsOf, isCurrency } from "@/lib/money";
 import { type SwitchInput, euVatCollectOn, ukVatCollectOn } from "@/lib/vat-registrations";
 
 /** What the checkout route does with the buyer before anything is held: go on, collect EU VAT, or refuse. */
@@ -184,9 +188,11 @@ export function applyEuCollect(
     chooseYourPrice: boolean;
     /** Set by createCheckout: lib/buyer-currency.ts BUYER_CURRENCY_LIVE, which would convert the amount after this. */
     buyerCurrencyLive: boolean;
-    costsCents?: (vatCents: number, currency: string) => number | null;
+    costsCents?: (vatCents: number, currency: string, returnCurrency?: string) => number | null;
     now?: Date;
     rates?: readonly EuVatRate[];
+    /** Tests only: HMRC's period rates (lib/hmrc-period-rates.ts) instead of HMRC_PERIOD_RATES. */
+    sterlingRates?: readonly HmrcPeriodRate[];
   },
 ): void {
   collectOn(body, input, false);
@@ -205,9 +211,11 @@ export function applyEuCollectCart(
     country: string;
     /** Set by createCartCheckout: lib/buyer-currency.ts BUYER_CURRENCY_LIVE, which would convert the amounts after this. */
     buyerCurrencyLive: boolean;
-    costsCents?: (vatCents: number, currency: string) => number | null;
+    costsCents?: (vatCents: number, currency: string, returnCurrency?: string) => number | null;
     now?: Date;
     rates?: readonly EuVatRate[];
+    /** Tests only: HMRC's period rates (lib/hmrc-period-rates.ts) instead of HMRC_PERIOD_RATES. */
+    sterlingRates?: readonly HmrcPeriodRate[];
   },
 ): void {
   collectOn(body, { ...input, chooseYourPrice: false }, true);
@@ -220,9 +228,11 @@ function collectOn(
     country: string;
     chooseYourPrice: boolean;
     buyerCurrencyLive: boolean;
-    costsCents?: (vatCents: number, currency: string) => number | null;
+    costsCents?: (vatCents: number, currency: string, returnCurrency?: string) => number | null;
     now?: Date;
     rates?: readonly EuVatRate[];
+    /** Tests only: HMRC's period rates (lib/hmrc-period-rates.ts) instead of HMRC_PERIOD_RATES. */
+    sterlingRates?: readonly HmrcPeriodRate[];
   },
   cart: boolean,
 ): void {
@@ -262,22 +272,39 @@ function collectOn(
   }
   if (!Number.isSafeInteger(total)) refuse("the lines' total");
   const now = input.now ?? new Date();
-  const vat = input.country === "GB" ? ukVat(total, currency, now) : vatOnTop(total, input.country, input.rates ?? EU_VAT_RATES, now);
+  const uk = input.country === "GB" ? ukVat(total, currency, now, input.sterlingRates ?? HMRC_PERIOD_RATES) : null;
+  const vat = input.country === "GB" ? uk?.vat ?? null : vatOnTop(total, input.country, input.rates ?? EU_VAT_RATES, now);
   if (!vat || vat.country !== input.country) refuse("no sourced rate, or no sterling rate");
-  const cost = (input.costsCents ?? euVatCollectionCostCents)(vat!.vatCents, currency);
+  // A UK sale is declared to HMRC in pounds whatever it was charged in, so its exchange-rate allowance is the pound's
+  // (unit 7); an EU sale keeps its own currency's, as before.
+  const cost = input.country === "GB"
+    ? (input.costsCents ?? euVatCollectionCostCents)(vat!.vatCents, currency, "gbp")
+    : (input.costsCents ?? euVatCollectionCostCents)(vat!.vatCents, currency);
   if (cost === null || !Number.isSafeInteger(cost) || cost < 0) refuse("the cost of receiving the VAT is unknown");
   const mark = input.country === "GB" ? "uk_vat" : "eu_vat";
   if (applyEuVatLines(body, { vat: vat!, recurring: false, vatCostsCents: cost, currency, mark }) !== "ok") refuse("the VAT line");
+  // The sale's VAT in sterling at HMRC's period rate, kept on the payment beside `uk_vat` for the invoice and the VAT
+  // Return (VAT Notice 700/21, 4.1: "expressed in sterling"): pence, the rate as HMRC wrote it, and its month.
+  if (uk?.sterling) body.set("payment_intent_data[metadata][uk_vat_gbp]", `${uk.sterling.pence}:${uk.sterling.perPound}:${uk.sterling.month}`);
 }
 
 /**
- * The UK VAT on a line, at the rate read on gov.uk while it is not past UK_VAT_RATE_VALID_UNTIL; null otherwise, and
- * null for a sale in any currency but pounds: its VAT must be stated in sterling at HMRC's rate at the time of the
- * supply (VAT Notice 700, 7.6), which is not read here.
+ * The UK VAT on a line, at the rate read on gov.uk while it is not past UK_VAT_RATE_VALID_UNTIL; null otherwise. A sale
+ * in pounds is itself in sterling. A sale in another store currency written in hundredths is charged at 20% in its own
+ * currency, and its VAT stated in sterling at HMRC's period rate for the supply's month (VAT Notice 700, 7.6;
+ * lib/hmrc-period-rates.ts): no row for that month and currency, or a currency not in hundredths, is null (unit 7).
  */
-function ukVat(amountCents: number, currency: string, now: Date): VatOnTop | null {
-  if (currency.toLowerCase() !== "gbp") return null;
-  if (!Number.isFinite(now.getTime()) || now.toISOString().slice(0, 10) > UK_VAT_RATE_VALID_UNTIL) return null;
+function ukVat(amountCents: number, currency: string, now: Date, table: readonly HmrcPeriodRate[]): { vat: VatOnTop; sterling: { pence: number; perPound: string; month: string } | null } | null {
+  if (!Number.isFinite(now.getTime())) return null;
+  const today = now.toISOString().slice(0, 10);
+  if (today > UK_VAT_RATE_VALID_UNTIL) return null;
   const vat = ukVatOnTop(amountCents);
-  return vat ? { ...vat, country: "GB" } : null;
+  if (!vat) return null;
+  const code = currency.toLowerCase();
+  if (code === "gbp") return { vat: { ...vat, country: "GB" }, sterling: null };
+  if (!isCurrency(code) || decimalsOf(code) !== 2) return null;
+  const rate = hmrcPeriodRate(code, today, table);
+  const pence = rate ? toPence(vat.vatCents, rate.perPound) : null;
+  if (!rate || pence === null) return null;
+  return { vat: { ...vat, country: "GB" }, sterling: { pence, perPound: rate.perPound, month: today.slice(0, 7) } };
 }
diff --git a/lib/eu-vat-collection-cost.ts b/lib/eu-vat-collection-cost.ts
index 6cd00307f5..d71d4e9f50 100644
--- a/lib/eu-vat-collection-cost.ts
+++ b/lib/eu-vat-collection-cost.ts
@@ -20,6 +20,7 @@
  * belong to the LLC's fixed costs (FX275). Unknown is never zero: an unread currency, an amount that is not a whole cent
  * count, an unreadable clock or no allowance in force each answer null. Pure: no IO.
  */
+import { decimalsOf, isCurrency } from "@/lib/money";
 import { DISPUTE_RESERVE_BPS, PROVIDER_FEES, REFUND_RESERVE_BPS, REMITTANCE_BPS } from "@/lib/receiving-costs";
 
 /** One reviewed allowance for the exchange-rate movement between a sale and the payment of its return, in basis points. */
@@ -79,12 +80,20 @@ function allowanceOf(currency: string, allowances: readonly VatFxAllowance[], da
   return valid.length ? Math.max(...valid.map((a) => a.bps)) : null;
 }
 
-/** The cost of receiving `vatCents` of VAT in `currency`, part by part, or null when any part is unknown. */
-export function vatCollectionCostOf(vatCents: number, currency: string, allowances: readonly VatFxAllowance[], now: Date): VatCollectionCost | null {
+/**
+ * The cost of receiving `vatCents` of VAT charged in `currency`, part by part, or null when any part is unknown. The
+ * exchange-rate allowance is the one of the currency the return is paid in (`returnCurrency`: euros for the OSS,
+ * pounds for HMRC), which is the charge's own currency unless named (unit 7: a UK sale in euros or dollars is declared
+ * in pounds). A named return currency lets the charge be in any store currency written in hundredths; without one,
+ * only euros and pounds are read, as before.
+ */
+export function vatCollectionCostOf(vatCents: number, currency: string, allowances: readonly VatFxAllowance[], now: Date, returnCurrency?: string): VatCollectionCost | null {
   if (!Number.isSafeInteger(vatCents) || vatCents < 0) return null;
   const code = typeof currency === "string" ? currency.toLowerCase() : "";
-  if (!CURRENCIES.has(code) || !Number.isFinite(now.getTime())) return null;
-  const fxBps = allowanceOf(code, allowances, now.toISOString().slice(0, 10));
+  const back = returnCurrency === undefined ? code : typeof returnCurrency === "string" ? returnCurrency.toLowerCase() : "";
+  if (!CURRENCIES.has(back) || !Number.isFinite(now.getTime())) return null;
+  if (returnCurrency === undefined ? !CURRENCIES.has(code) : !(isCurrency(code) && decimalsOf(code) === 2)) return null;
+  const fxBps = allowanceOf(back, allowances, now.toISOString().slice(0, 10));
   if (fxBps === null) return null;
   const s = PROVIDER_FEES.stripe;
   const stripe = up(vatCents, s.cardBps) + up(vatCents, s.internationalBps) + up(vatCents, s.conversionBps) + up(vatCents, s.billingBps) + up(vatCents, s.taxBps);
@@ -109,5 +118,5 @@ export function vatCollectionCostOf(vatCents: number, currency: string, allowanc
 }
 
 /** The checkout's figure: the fee's part under the reviewed allowances, today; null (refused) while none is reviewed. */
-export const euVatCollectionCostCents = (vatCents: number, currency: string): number | null =>
-  vatCollectionCostOf(vatCents, currency, REVIEWED_VAT_FX_ALLOWANCES, new Date())?.feeCents ?? null;
+export const euVatCollectionCostCents = (vatCents: number, currency: string, returnCurrency?: string): number | null =>
+  vatCollectionCostOf(vatCents, currency, REVIEWED_VAT_FX_ALLOWANCES, new Date(), returnCurrency)?.feeCents ?? null;
diff --git a/lib/hmrc-period-rates.ts b/lib/hmrc-period-rates.ts
new file mode 100644
index 0000000000..07201a9d93
--- /dev/null
+++ b/lib/hmrc-period-rates.ts
@@ -0,0 +1,109 @@
+/**
+ * HMRC's period rates of exchange, read for UK VAT on a sale in another currency than pounds (789 [IV1] step 3,
+ * unit 7). VAT Notice 700, 7.6 (25/06/2026, force of law under VAT Act 1994 Sch. 6 para 11): the VAT is "expressed in
+ * sterling", converted at the UK market selling rate at the time of the supply or, adopted for all supplies, "the
+ * period rate of exchange published by HMRC for customs purposes". Marktmorgen adopts the period rate: one rate per
+ * calendar month and currency, published by HMRC before the month starts, given as units of the currency per £1.
+ *
+ * HMRC publishes the monthly rates on the UK Trade Tariff service (https://www.trade-tariff.service.gov.uk/exchange_rates).
+ * The owner authorized downloading that public publication (OWNER-20261121-HHMM-HMRC-EXCHANGE-RATES, 21/11/2026): no
+ * account, no key, no terms. November and December 2026 were downloaded on 21/11/2026 and are kept byte for byte in
+ * docs/hmrc-exchange-rates/, each with its exact address and SHA-256 (HMRC_RATE_FILES); tests/hmrc-period-rates-source
+ * .test.ts checks every row against its file. A row is added only as HMRC published it; a month or currency with no
+ * row is unknown, never a guess and never another source's rate. Before opening, the rows are read again at the source.
+ * Pure: no IO.
+ */
+import type { UkSterlingRate } from "@/lib/uk-vat";
+
+export type HmrcPeriodRate = Readonly<{
+  /** The calendar month the rate applies to, YYYY-MM. */
+  month: string;
+  /** ISO 4217, upper case; never GBP. */
+  currency: string;
+  /** Units of the currency per £1, exactly as HMRC wrote it. */
+  perPound: string;
+  /** The https page the rate was read on, and the UTC day it was read. */
+  source: string;
+  readOn: string;
+}>;
+
+/** HMRC's monthly files as downloaded, kept byte for byte in docs/hmrc-exchange-rates/ (tests/hmrc-period-rates-source.test.ts). */
+export type HmrcRateFile = Readonly<{ month: string; path: string; source: string; readOn: string; sha256: string }>;
+
+export const HMRC_RATE_FILES: readonly HmrcRateFile[] = Object.freeze([
+  { month: "2026-11", path: "docs/hmrc-exchange-rates/monthly_csv_2026-11.csv", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21", sha256: "0938d0c8ecb918aa56643b1e4d0db7b117818094bddb8ea93b0703005fbe1676" },
+  { month: "2026-12", path: "docs/hmrc-exchange-rates/monthly_csv_2026-12.csv", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21", sha256: "a16e7167467059dda4e4984002824543cc8d08048e66536fd034a6c7be56e55d" },
+]);
+
+/** Every store currency written in hundredths but pounds, for each month in HMRC_RATE_FILES, as HMRC wrote the rate. */
+export const HMRC_PERIOD_RATES: readonly HmrcPeriodRate[] = Object.freeze([
+  { month: "2026-11", currency: "AUD", perPound: "1.9052", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "CAD", perPound: "1.8822", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "CHF", perPound: "1.1046", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "DKK", perPound: "8.9172", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "EUR", perPound: "1.1930", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "HKD", perPound: "10.5124", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "MXN", perPound: "24.7810", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "NOK", perPound: "12.5386", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "NZD", perPound: "2.3544", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "PLN", perPound: "5.2056", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "SEK", perPound: "13.2475", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "SGD", perPound: "1.7112", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-11", currency: "USD", perPound: "1.3396", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-11.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "AUD", perPound: "1.9556", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "CAD", perPound: "1.8828", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "CHF", perPound: "1.1090", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "DKK", perPound: "8.9719", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "EUR", perPound: "1.2003", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "HKD", perPound: "10.3241", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "MXN", perPound: "24.3911", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "NOK", perPound: "12.7389", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "NZD", perPound: "2.3947", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "PLN", perPound: "5.2978", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "SEK", perPound: "13.3671", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "SGD", perPound: "1.6972", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+  { month: "2026-12", currency: "USD", perPound: "1.3158", source: "https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_2026-12.csv", readOn: "2026-11-21" },
+]);
+
+const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
+const DAY = /^\d{4}-\d{2}-\d{2}$/;
+const RATE = /^(0|[1-9]\d{0,6})(\.\d{1,6})?$/;
+const CURRENCY = /^[A-Z]{3}$/;
+
+function realDay(value: unknown): value is string {
+  if (typeof value !== "string" || !DAY.test(value)) return false;
+  const time = Date.parse(`${value}T00:00:00Z`);
+  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
+}
+
+function httpsSource(value: unknown): boolean {
+  if (typeof value !== "string") return false;
+  try {
+    const url = new URL(value);
+    return url.protocol === "https:" && url.hostname.length > 0;
+  } catch {
+    return false;
+  }
+}
+
+function positiveRate(value: unknown): value is string {
+  return typeof value === "string" && RATE.test(value) && /[1-9]/.test(value);
+}
+
+/**
+ * HMRC's period rate for a sale in `currency` supplied on `day` (YYYY-MM-DD), as lib/uk-vat.ts reads it, or null when
+ * the month has no single readable row for that currency read on or before the day. Two rows that disagree are unknown.
+ */
+export function hmrcPeriodRate(currency: string, day: string, table: readonly HmrcPeriodRate[] = HMRC_PERIOD_RATES): UkSterlingRate | null {
+  const code = typeof currency === "string" ? currency.toUpperCase() : "";
+  if (!CURRENCY.test(code) || code === "GBP" || !realDay(day) || !Array.isArray(table)) return null;
+  const month = day.slice(0, 7);
+  const rows = table.filter((row) => row && row.currency === code && row.month === month);
+  if (rows.length === 0) return null;
+  if (rows.some((row) => !MONTH.test(row.month) || !positiveRate(row.perPound) || !httpsSource(row.source) || !realDay(row.readOn) || row.readOn > day)) return null;
+  const rates = new Set(rows.map((row) => row.perPound));
+  if (rates.size !== 1) return null;
+  const sources = new Set(rows.map((row) => row.source));
+  if (sources.size !== 1) return null;
+  return { perPound: rows[0].perPound, basis: "hmrc-period", day, source: rows[0].source };
+}
diff --git a/tests/eu-vat-collect-cart.test.ts b/tests/eu-vat-collect-cart.test.ts
index 5e55d7fcc4..cf0c3e0854 100644
--- a/tests/eu-vat-collect-cart.test.ts
+++ b/tests/eu-vat-collect-cart.test.ts
@@ -154,7 +154,8 @@ async function main(): Promise<void> {
   is("no reviewed cost of receiving the VAT: refused, never zero", refusedUntouched(cartBody(), { costsCents: undefined }), ["refused", true]);
   is("a negative cost: refused", refusedUntouched(cartBody(), { costsCents: () => -1 }), ["refused", true]);
   is("no sourced rate for the country: refused", refusedUntouched(cartBody(), { country: "IT" }), ["refused", true]);
-  is("a UK cart in euros (no sterling rate): refused", refusedUntouched(cartBody(), { country: "GB" }), ["refused", true]);
+  // Since unit 7 HMRC's period rates are read; a month with no rate is given here as an empty table.
+  is("a UK cart in euros (no sterling rate): refused", refusedUntouched(cartBody(), { country: "GB", sterlingRates: [] }), ["refused", true]);
   is("the buyer's currency conversion live: refused", refusedUntouched(cartBody(), { buyerCurrencyLive: true }), ["refused", true]);
   const box = cartBody();
   box.set("allow_promotion_codes", "true");
diff --git a/tests/hmrc-period-rates-source.test.ts b/tests/hmrc-period-rates-source.test.ts
new file mode 100644
index 0000000000..9fa1634c68
--- /dev/null
+++ b/tests/hmrc-period-rates-source.test.ts
@@ -0,0 +1,74 @@
+/**
+ * 789 [IV1] step 3, unit 7 (owner OWNER-20261121-HHMM-HMRC-EXCHANGE-RATES, 21/11/2026): HMRC's monthly exchange rates,
+ * downloaded from the public publication on the UK Trade Tariff service and kept byte for byte in
+ * docs/hmrc-exchange-rates/, checked here against lib/hmrc-period-rates.ts. It holds that:
+ *   - each kept file is the one downloaded: its SHA-256 is the one recorded in HMRC_RATE_FILES;
+ *   - every row of HMRC_PERIOD_RATES is in its month's file, the same currency and the same rate, and the file's dates
+ *     cover exactly that calendar month; its source is the file's exact address and it was read on the recorded day;
+ *   - every store currency written in hundredths (lib/money.ts), but pounds, has a row for every recorded month, and
+ *     nothing else has one (yen is not in hundredths);
+ *   - a month with no file has no row, so a UK sale in another currency in that month is refused.
+ */
+import { createHash } from "node:crypto";
+import { readFileSync } from "node:fs";
+import { CURRENCIES, decimalsOf } from "@/lib/money";
+import { HMRC_PERIOD_RATES, HMRC_RATE_FILES, hmrcPeriodRate } from "@/lib/hmrc-period-rates";
+import { done, is, part } from "./check";
+
+function rowsOf(csv: string): Map<string, { rate: string; start: string; end: string }[]> {
+  const out = new Map<string, { rate: string; start: string; end: string }[]>();
+  const [header, ...lines] = csv.trim().split(/\r?\n/);
+  if (header !== "Country/Territories,Currency,Currency Code,Currency Units per £1,Start date,End date") throw new Error(`unexpected header: ${header}`);
+  for (const line of lines) {
+    const cells = line.split(",");
+    if (cells.length !== 6) throw new Error(`unexpected line: ${line}`);
+    const [, , code, rate, start, end] = cells;
+    out.set(code, [...(out.get(code) ?? []), { rate, start, end }]);
+  }
+  return out;
+}
+/** "01/11/2026" → "2026-11-01". */
+const iso = (d: string) => `${d.slice(6, 10)}-${d.slice(3, 5)}-${d.slice(0, 2)}`;
+const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
+
+function main(): void {
+  part("Each kept file is the one downloaded");
+  is("two months are recorded", HMRC_RATE_FILES.map((f) => f.month), ["2026-11", "2026-12"]);
+  const files = new Map<string, Map<string, { rate: string; start: string; end: string }[]>>();
+  for (const file of HMRC_RATE_FILES) {
+    const bytes = readFileSync(file.path);
+    is(`${file.month}: the SHA-256 recorded is the file's`, createHash("sha256").update(bytes).digest("hex"), file.sha256);
+    is(`${file.month}: the exact address of HMRC's monthly file`, file.source, `https://www.trade-tariff.service.gov.uk/api/v2/exchange_rates/files/monthly_csv_${file.month}.csv`);
+    is(`${file.month}: kept under its month`, file.path, `docs/hmrc-exchange-rates/monthly_csv_${file.month}.csv`);
+    files.set(file.month, rowsOf(bytes.toString("utf8")));
+  }
+
+  part("Every row is in its month's file, rate and dates exactly");
+  let inFile = true;
+  for (const row of HMRC_PERIOD_RATES) {
+    const file = HMRC_RATE_FILES.find((f) => f.month === row.month);
+    const found = files.get(row.month)?.get(row.currency) ?? [];
+    const same = found.length > 0 && found.every((r) => r.rate === row.perPound && iso(r.start) === `${row.month}-01` && iso(r.end) === lastDay(row.month));
+    if (!file || !same || row.source !== file.source || row.readOn !== file.readOn) {
+      inFile = false;
+      console.log(`  not as in the file: ${JSON.stringify(row)}`);
+    }
+  }
+  is("each of the table's rows", inFile, true);
+
+  part("Every store currency in hundredths but pounds, every recorded month, and nothing else");
+  const expected = CURRENCIES.map((c) => c.code).filter((c) => c !== "gbp" && decimalsOf(c) === 2).map((c) => c.toUpperCase()).sort();
+  for (const file of HMRC_RATE_FILES) {
+    is(`${file.month}: the currencies with a row`, HMRC_PERIOD_RATES.filter((r) => r.month === file.month).map((r) => r.currency).sort(), expected);
+  }
+  is("no yen row", HMRC_PERIOD_RATES.some((r) => r.currency === "JPY"), false);
+
+  part("Read as the checkout reads them");
+  is("euros on 1 December 2026", hmrcPeriodRate("eur", "2026-12-01")?.perPound, files.get("2026-12")!.get("EUR")![0].rate);
+  is("dollars on 30 November 2026", hmrcPeriodRate("usd", "2026-11-30")?.perPound, files.get("2026-11")!.get("USD")![0].rate);
+  is("January 2027 has no file: unknown", hmrcPeriodRate("eur", "2027-01-04"), null);
+
+  done();
+}
+
+main();
diff --git a/tests/uk-vat-collect-card.test.ts b/tests/uk-vat-collect-card.test.ts
index f8d4797d25..2f2e10b891 100644
--- a/tests/uk-vat-collect-card.test.ts
+++ b/tests/uk-vat-collect-card.test.ts
@@ -130,11 +130,13 @@ async function main(): Promise<void> {
   is("the fee is the VAT and its cost, so it never comes out of the share or the revenue", body.get("payment_intent_data[application_fee_amount]"), String(580 + 12));
   is("marked uk_vat, never eu_vat", [body.get("payment_intent_data[metadata][uk_vat]"), body.has("payment_intent_data[metadata][eu_vat]")], ["GB:2000:580", false]);
   is("and the creator's own automatic tax off for this sale", body.has("automatic_tax[enabled]"), false);
-  // RED → GREEN: a sale in another currency has no sterling rate here, so it refuses with the body untouched.
+  // RED → GREEN: a sale in another currency with no sterling rate for its month refuses with the body untouched. Since
+  // unit 7 HMRC's period rates are read (lib/hmrc-period-rates.ts, tests/uk-vat-other-currency.test.ts), so the month
+  // with no rate is given here as an empty table.
   for (const currency of ["eur", "usd"]) {
     const other = plainBody(currency);
     const before = other.toString();
-    is(`a sale in ${currency}: no sterling rate, refused, the body untouched`, [tryCollect(other), other.toString()], ["refused", before]);
+    is(`a sale in ${currency}: no sterling rate, refused, the body untouched`, [tryCollect(other, { sterlingRates: [] }), other.toString()], ["refused", before]);
   }
   const late = plainBody();
   is("past the rate's review date: refused, the body untouched", [tryCollect(late, { now: LATE }), late.toString()], ["refused", plainBody().toString()]);
diff --git a/tests/uk-vat-other-currency.test.ts b/tests/uk-vat-other-currency.test.ts
new file mode 100644
index 0000000000..897da12fd0
--- /dev/null
+++ b/tests/uk-vat-other-currency.test.ts
@@ -0,0 +1,114 @@
+/**
+ * 789 [IV1] step 3, unit 7 (coordinator, 21/11/2026 12:24 UTC, option b): a UK sale in another currency than pounds.
+ * Its VAT is charged on top in the sale's currency, but the invoice and the VAT Return need it in sterling at HMRC's
+ * period rate for the supply's month (VAT Notice 700, 7.6), read from lib/hmrc-period-rates.ts. It holds that:
+ *   - a month with no row in HMRC's table refuses a UK sale in euros or dollars exactly as before, the body untouched,
+ *     never collected without a sterling figure (the table holds only the months downloaded from HMRC);
+ *   - a row is read only for the supply's month and currency, with a rate as HMRC writes it (units per £1), an https
+ *     source with a host and a real read-on day no later than the supply; two rows that disagree are unknown;
+ *   - with a row injected HERE ONLY, the sale is collected in its own currency at 20%, its sterling VAT kept on the
+ *     payment as `uk_vat_gbp` (pence, rate, month), and the cost of receiving it reads the POUND allowance, the
+ *     return's currency, never the sale's; an EU sale keeps reading its own currency's;
+ *   - a currency not written in hundredths (yen) is refused: toPence reads hundredths only.
+ * Synthetic data only.
+ */
+import { EuVatCollectRefused, applyEuCollect } from "@/lib/eu-vat-collect";
+import { HMRC_PERIOD_RATES, type HmrcPeriodRate, hmrcPeriodRate } from "@/lib/hmrc-period-rates";
+import { vatCollectionCostOf, type VatFxAllowance } from "@/lib/eu-vat-collection-cost";
+import { toPence } from "@/lib/uk-vat";
+import { done, is, part } from "./check";
+
+const NOW = new Date("2026-12-01T12:00:00Z");
+const ROW: HmrcPeriodRate = { month: "2026-12", currency: "EUR", perPound: "1.1834", source: "https://example.invalid/hmrc/2026-12", readOn: "2026-11-27" };
+const USD: HmrcPeriodRate = { ...ROW, currency: "USD", perPound: "1.2713", source: "https://example.invalid/hmrc/2026-12-usd" };
+const JPY: HmrcPeriodRate = { ...ROW, currency: "JPY", perPound: "190.12" };
+const SWITCH = {
+  reviewed: true,
+  seller: { legalName: "Synthetic Seller LLC", address: "1 Test Street, Wilmington, DE 19801, United States" },
+  uk: { vatNumber: "123456789", effectiveFrom: "2026-11-01" },
+  reviews: [{ jurisdiction: "UK", registration: "123456789", reviewedOn: "2026-11-15", reviewer: "owner" }],
+};
+void SWITCH;
+const body = (currency: string, cents = 2900) =>
+  new URLSearchParams({
+    mode: "payment",
+    "adaptive_pricing[enabled]": "false",
+    "line_items[0][quantity]": "1",
+    "line_items[0][price_data][currency]": currency,
+    "line_items[0][price_data][unit_amount]": String(cents),
+    "line_items[0][price_data][product_data][name]": "Pattern pack",
+  });
+const calls: unknown[][] = [];
+const cost = (...args: unknown[]) => {
+  calls.push(args);
+  return 12;
+};
+const tryCollect = (b: URLSearchParams, extra: Record<string, unknown> = {}) => {
+  try {
+    applyEuCollect(b, { country: "GB", chooseYourPrice: false, buyerCurrencyLive: false, costsCents: cost, now: NOW, ...extra } as Parameters<typeof applyEuCollect>[1]);
+    return "collected";
+  } catch (error) {
+    return error instanceof EuVatCollectRefused ? "refused" : `threw ${String(error)}`;
+  }
+};
+
+function main(): void {
+  part("A month with no HMRC row: a UK sale in another currency is refused as before");
+  is("no row for January 2027 in the real table", HMRC_PERIOD_RATES.some((r) => r.month === "2027-01"), false);
+  const euros = body("eur");
+  const untouched = euros.toString();
+  is("a UK sale in euros in a month with no row: refused, the body untouched", [tryCollect(euros, { sterlingRates: [] }), euros.toString() === untouched], ["refused", true]);
+  is("a UK sale in pounds: collected as before", tryCollect(body("gbp")), "collected");
+
+  part("A row is read only when it fits the supply");
+  is("the month's row for the currency", hmrcPeriodRate("EUR", "2026-12-01", [ROW]), { perPound: "1.1834", basis: "hmrc-period", day: "2026-12-01", source: ROW.source });
+  is("lower-case currency reads the same row", hmrcPeriodRate("eur", "2026-12-31", [ROW])?.perPound, "1.1834");
+  for (const [label, table, currency, day] of [
+    ["another month", [ROW], "EUR", "2026-11-30"],
+    ["another currency", [ROW], "USD", "2026-12-01"],
+    ["pounds themselves", [{ ...ROW, currency: "GBP" }], "GBP", "2026-12-01"],
+    ["a rate that does not read", [{ ...ROW, perPound: "1,18" }], "EUR", "2026-12-01"],
+    ["a zero rate", [{ ...ROW, perPound: "0" }], "EUR", "2026-12-01"],
+    ["no https source", [{ ...ROW, source: "http://example.invalid/x" }], "EUR", "2026-12-01"],
+    ["an https prefix without a host", [{ ...ROW, source: "https://" }], "EUR", "2026-12-01"],
+    ["a month that is not a month", [{ ...ROW, month: "2026-13" }], "EUR", "2026-12-01"],
+    ["read after the supply", [{ ...ROW, readOn: "2026-12-02" }], "EUR", "2026-12-01"],
+    ["a read-on day that does not exist", [{ ...ROW, readOn: "2026-11-31" }], "EUR", "2026-12-01"],
+    ["two rows that disagree", [ROW, { ...ROW, perPound: "1.1900" }], "EUR", "2026-12-01"],
+    ["a supply day that does not exist", [ROW], "EUR", "2026-12-32"],
+  ] as const) is(`${label}: unknown`, hmrcPeriodRate(currency, day, table as readonly HmrcPeriodRate[]), null);
+  is("the same row twice: read once", hmrcPeriodRate("EUR", "2026-12-01", [ROW, { ...ROW }])?.perPound, "1.1834");
+
+  part("With a row injected here only: collected in the sale's currency, its sterling VAT kept");
+  calls.length = 0;
+  const eurSale = body("eur");
+  is("a UK sale in euros: collected", tryCollect(eurSale, { sterlingRates: [ROW] }), "collected");
+  is("the VAT line is 20% of the euro amount", eurSale.get("line_items[1][price_data][unit_amount]"), "580");
+  is("marked uk_vat, never eu_vat", [eurSale.get("payment_intent_data[metadata][uk_vat]"), eurSale.has("payment_intent_data[metadata][eu_vat]")], ["GB:2000:580", false]);
+  is("its sterling VAT kept: pence, the rate and its month", eurSale.get("payment_intent_data[metadata][uk_vat_gbp]"), `${toPence(580, "1.1834")}:1.1834:2026-12`);
+  is("the fee is the VAT and the cost of receiving it", eurSale.get("payment_intent_data[application_fee_amount]"), String(580 + 12));
+  is("the cost reads the pound allowance, the return's currency", calls.at(-1), [580, "eur", "gbp"]);
+  const usdSale = body("usd", 10_000);
+  is("a UK sale in dollars: collected at its own row", [tryCollect(usdSale, { sterlingRates: [ROW, USD] }), usdSale.get("payment_intent_data[metadata][uk_vat_gbp]")], ["collected", `${toPence(2000, "1.2713")}:1.2713:2026-12`]);
+  is("a UK sale in pounds keeps no sterling line: it is sterling", (() => { const b = body("gbp"); tryCollect(b, { sterlingRates: [ROW] }); return b.has("payment_intent_data[metadata][uk_vat_gbp]"); })(), false);
+  const yen = body("jpy", 3000);
+  is("yen, not written in hundredths: refused, untouched", [tryCollect(yen, { sterlingRates: [JPY] }), yen.has("line_items[1][quantity]")], ["refused", false]);
+  is("a month with no row: refused", tryCollect(body("eur"), { sterlingRates: [ROW], now: new Date("2026-11-30T12:00:00Z") }), "refused");
+
+  part("The cost of receiving reads the return's currency");
+  const allowances: VatFxAllowance[] = [
+    { currency: "eur", bps: 300, source: "https://example.invalid/fx-eur", checkedOn: "2026-11-20", validThrough: "2027-03-31" },
+    { currency: "gbp", bps: 500, source: "https://example.invalid/fx-gbp", checkedOn: "2026-11-20", validThrough: "2027-03-31" },
+  ];
+  const eurToGbp = vatCollectionCostOf(580, "eur", allowances, NOW, "gbp");
+  is("a euro sale whose return is in pounds: the pound allowance", eurToGbp?.fxCents, Math.ceil((580 * 500) / 10_000));
+  is("an EU sale in euros: its own currency's, as before", vatCollectionCostOf(580, "eur", allowances, NOW)?.fxCents, Math.ceil((580 * 300) / 10_000));
+  is("a dollar sale whose return is in pounds: priced", vatCollectionCostOf(2000, "usd", allowances, NOW, "gbp") !== null, true);
+  is("a dollar sale with no return currency named: unknown, as before", vatCollectionCostOf(2000, "usd", allowances, NOW), null);
+  is("a yen sale: unknown, whatever the return", vatCollectionCostOf(2000, "jpy", allowances, NOW, "gbp"), null);
+  is("a return in any other currency: unknown", vatCollectionCostOf(2000, "eur", allowances, NOW, "usd"), null);
+
+  done();
+}
+
+main();


===== SAÍDA DOS TESTES DOS ARQUIVOS DE TESTE TOCADOS (rodados nessa versão) =====
--- eu-vat-collect-cart.test.ts (exit 0) ---
the old loop
  ok    IP US, billing US, 2 product(s): exactly the old loop
  ok    IP DE, billing DE, 1 product(s): exactly the old loop
  ok    IP DE, billing DE, 2 product(s): exactly the old loop
  ok    IP DE, billing DE, 2 product(s): exactly the old loop
  ok    IP FR, billing FR, 1 product(s): exactly the old loop
  ok    IP FR, billing FR, 2 product(s): exactly the old loop
  ok    IP FR, billing FR, 2 product(s): exactly the old loop
  ok    IP GB, billing GB, 1 product(s): exactly the old loop
  ok    IP GB, billing GB, 2 product(s): exactly the old loop
  ok    IP GB, billing GB, 2 product(s): exactly the old loop
  ok    IP US, billing FR, 1 product(s): exactly the old loop
  ok    IP US, billing FR, 2 product(s): exactly the old loop
  ok    IP US, billing FR, 2 product(s): exactly the old loop
  ok    IP DE, billing -, 1 product(s): exactly the old loop
  ok    IP DE, billing -, 2 product(s): exactly the old loop
  ok    IP DE, billing -, 2 product(s): exactly the old loop
  ok    IP -, billing -, 1 product(s): exactly the old loop
  ok    IP -, billing -, 2 product(s): exactly the old loop
  ok    IP -, billing -, 2 product(s): exactly the old loop
  ok    IP CA, billing CA, 1 product(s): exactly the old loop
  ok    IP CA, billing CA, 2 product(s): exactly the old loop
  ok    IP CA, billing CA, 2 product(s): exactly the old loop

Collect on, injected here only: which carts collect
  ok    two electronic products, a German buyer: collected in Germany
  ok    two electronic products, a UK buyer: collected in the UK
  ok    a product that ships in the cart: refused as today
  ok    the UK with an unclassified product: refused as today
  ok    evidence that disagrees: refused as today
  ok    a US buyer: goes on with nothing collected
  ok    no billing country: asked for it, as today

The VAT on top of the cart's lines
  ok    two lines in euros: collected
  ok    19% on the sum of the lines (2900 + 1500 = 4400 → 836), as one more line
  ok    the fee is the VAT and its cost, never the share or the revenue
  ok    marked eu_vat, and the creator's automatic tax off for this sale
  ok    a UK cart in pounds: 20% on the sum, marked uk_vat
  ok    a cart of one product: collected as a one-off sale would be

Every unknown refuses, with the body untouched
  ok    no reviewed cost of receiving the VAT: refused, never zero
  ok    a negative cost: refused
  ok    no sourced rate for the country: refused
  ok    a UK cart in euros (no sterling rate): refused
  ok    the buyer's currency conversion live: refused
  ok    a code box (a code could change the amount after): refused
  ok    a code from a link: refused
  ok    shipping: refused
  ok    a quantity other than one: refused
  ok    lines in different currencies: refused
  ok    lines numbered with a gap: refused
  ok    Stripe's conversion not set off: refused
  ok    more lines than a cart holds: refused
  ok    the one-off checkout handed two lines: refused, the body untouched

The route and createCartCheckout, with the Stripe stand-in
  ok    an EU cart today: back to the cart with abroad, Stripe not asked
  ok    a US cart: Stripe's page opens once
  ok    with two lines, no VAT line, no VAT mark and no fee, as before
  ok    the route asks the cart gate, not consumerGate product by product
  ok    and hands createCartCheckout euVat only when the gate said to collect
  ok    a refusal for the VAT gives back the held units
  ok    and the hold count, and goes back to the cart with abroad
  ok    createCartCheckout touches the body for VAT only when handed euVat, after the currency is set
  ok    createCartCheckout with euVat undefined sends the same body, byte for byte
  ok    handed euVat with no reviewed cost: refused, Stripe never asked
  ok    handed euVat with a cost: Stripe asked once
  ok    the VAT line on top of the two products' own amounts
  ok    the fee of the VAT and its cost, and no automatic tax from the creator's account

65 checks, all passing.

--- hmrc-period-rates-source.test.ts (exit 0) ---

Each kept file is the one downloaded
  ok    two months are recorded
  ok    2026-11: the SHA-256 recorded is the file's
  ok    2026-11: the exact address of HMRC's monthly file
  ok    2026-11: kept under its month
  ok    2026-12: the SHA-256 recorded is the file's
  ok    2026-12: the exact address of HMRC's monthly file
  ok    2026-12: kept under its month

Every row is in its month's file, rate and dates exactly
  ok    each of the table's rows

Every store currency in hundredths but pounds, every recorded month, and nothing else
  ok    2026-11: the currencies with a row
  ok    2026-12: the currencies with a row
  ok    no yen row

Read as the checkout reads them
  ok    euros on 1 December 2026
  ok    dollars on 30 November 2026
  ok    January 2027 has no file: unknown

14 checks, all passing.

--- uk-vat-collect-card.test.ts (exit 0) ---

Nothing collects today: the real values
  ok    no deemed-supplier record and the UK switch off
  ok    a UK buyer: exactly consumerGate's refusal
  ok    and consumerGate refuses them
  ok    even a product classified as not an e-publication: the real switch is off

The UK on, injected here only: who is collected
  ok    both items in GB, an electronic service, not an e-publication: collected
  ok    the product's classification unknown: refused as today
  ok    an e-publication (zero-rated in the UK): refused as today
  ok    the IP in GB, the billing country in France: refused as today
  ok    the Isle of Man: refused as today
  ok    goods shipped to the UK: refused as today
  ok    past the rate's review date: refused as today
  ok    no UK registration in the switch: refused as today
  ok    only the EU recorded as collect: a UK buyer refused as today
  ok    a German buyer with only the UK on: refused as today
  ok    a US buyer: goes on with nothing collected
  ok    no billing country: asked for it, as today

The VAT on top, in pounds, marked for the UK return
  ok    a plain one-off in pounds: collected
  ok    20% on the line's own amount (2900 → 580)
  ok    named for the buyer
  ok    the fee is the VAT and its cost, so it never comes out of the share or the revenue
  ok    marked uk_vat, never eu_vat
  ok    and the creator's own automatic tax off for this sale
  ok    a sale in eur: no sterling rate, refused, the body untouched
  ok    a sale in usd: no sterling rate, refused, the body untouched
  ok    past the rate's review date: refused, the body untouched
  ok    no reviewed cost of receiving the VAT: refused, never zero
  ok    a negative cost: refused
  ok    an EU sale still carries eu_vat, not uk_vat (the EU path unchanged)

The route and createCheckout, with the Stripe stand-in
  ok    a UK buyer today: back with abroad, Stripe not asked
  ok    handed the UK with no reviewed cost: refused, Stripe never asked
  ok    handed the UK with a cost: Stripe asked once
  ok    in pounds, with the VAT line on top of the product's own amount
  ok    the fee of the VAT and its cost (the plan's share is 0% today), marked uk_vat

33 checks, all passing.

--- uk-vat-other-currency.test.ts (exit 0) ---

A month with no HMRC row: a UK sale in another currency is refused as before
  ok    no row for January 2027 in the real table
  ok    a UK sale in euros in a month with no row: refused, the body untouched
  ok    a UK sale in pounds: collected as before

A row is read only when it fits the supply
  ok    the month's row for the currency
  ok    lower-case currency reads the same row
  ok    another month: unknown
  ok    another currency: unknown
  ok    pounds themselves: unknown
  ok    a rate that does not read: unknown
  ok    a zero rate: unknown
  ok    no https source: unknown
  ok    an https prefix without a host: unknown
  ok    a month that is not a month: unknown
  ok    read after the supply: unknown
  ok    a read-on day that does not exist: unknown
  ok    two rows that disagree: unknown
  ok    a supply day that does not exist: unknown
  ok    the same row twice: read once

With a row injected here only: collected in the sale's currency, its sterling VAT kept
  ok    a UK sale in euros: collected
  ok    the VAT line is 20% of the euro amount
  ok    marked uk_vat, never eu_vat
  ok    its sterling VAT kept: pence, the rate and its month
  ok    the fee is the VAT and the cost of receiving it
  ok    the cost reads the pound allowance, the return's currency
  ok    a UK sale in dollars: collected at its own row
  ok    a UK sale in pounds keeps no sterling line: it is sterling
  ok    yen, not written in hundredths: refused, untouched
  ok    a month with no row: refused

The cost of receiving reads the return's currency
  ok    a euro sale whose return is in pounds: the pound allowance
  ok    an EU sale in euros: its own currency's, as before
  ok    a dollar sale whose return is in pounds: priced
  ok    a dollar sale with no return currency named: unknown, as before
  ok    a yen sale: unknown, whatever the return
  ok    a return in any other currency: unknown

34 checks, all passing.
