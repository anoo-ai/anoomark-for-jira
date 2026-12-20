// Sample labels for trying the app: an infant formula case label.
// v1 is the approved version, with a GS1 Digital Link QR. v2 is a change that
// came back from a new ERP date format and a wider barcode and lost the QR
// (a template error). v3 is the corrected change.
export const SAMPLE_NAME = 'formula-case';
export const SAMPLE_V1 = "^XA\n^CI28\n^PW812^LL609^LH0,0\n^FO32,28^A0N,40,40^FDInfant Formula Stage 1, 800 g^FS\n^FO32,76^A0N,28,28^FDCase of 6 tins   Contains: MILK, SOY^FS\n^FO32,122^A0N,30,30^FDLOT L2715B      USE BY 05 JUN 2027^FS\n^FO48,190^BY2^BCN,180,Y,N,N,D^FD(01)09506000134352(17)270605(10)L2715B^FS\n^FO620,440^BY2^BQN,2,4^FDQA,https://id.gs1.org/01/09506000134352/10/L2715B?17=270605^FS\n^XZ\n";
export const SAMPLE_V2 = "^XA\n^CI28\n^PW812^LL609^LH0,0\n^FO32,28^A0N,40,40^FDInfant Formula Stage 1, 800 g^FS\n^FO32,76^A0N,28,28^FDCase of 6 tins   Contains: MILK, SOY^FS\n^FO32,122^A0N,30,30^FDLOT L2715B      USE BY 06/05/2027^FS\n^FO48,190^BY3^BCN,180,Y,N,N,D^FD(01)09506000134352(17)270506(10)L2715B^FS\n^XZ\n";
export const SAMPLE_V3 = "^XA\n^CI28\n^PW812^LL609^LH0,0\n^FO32,28^A0N,40,40^FDInfant Formula Stage 1, 800 g^FS\n^FO32,76^A0N,28,28^FDCase of 6 tins   Contains: MILK, SOY^FS\n^FO32,122^A0N,30,30^FDLOT L2715B      USE BY 05 JUN 2027^FS\n^FO48,190^BY2^BCN,180,Y,N,N,D^FD(01)09506000134352(17)270605(10)L2715B^FS\n^FO620,440^BY2^BQN,2,4^FDQA,https://id.gs1.org/01/09506000134352/10/L2715B?17=270605^FS\n^XZ\n";
