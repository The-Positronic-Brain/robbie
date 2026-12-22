/**
 * Words that say nothing about what a note is about, in Spanish and English.
 *
 * Suggestions (ADR 0027) call a word distinctive when it is rare among the notes of a space. In a
 * space with ten notes nearly every word is rare, "today" and "buy" included, so rarity alone
 * would connect everything with everything. This list is what carries the decision until there are
 * enough notes for counting to mean something, and it stays in force afterwards: a common word
 * never suggests, however seldom this person happens to write it.
 *
 * Function words, everyday verbs, time, quantities, and the vocabulary of organising work itself
 * (meeting, task, payment, design). Not the vocabulary of any trade: "wing" and "carbon" are
 * exactly what should count. Written with no accents; compared after [stem].
 */
const LIST = `
a al algo alguien algun alguna alguno algunos ante antes apenas aqui asi atras aun aunque ayer bajo
bastante bien bueno buena buenos buenas cada casi cerca cierto claro como con conmigo contra cosa cosas
cual cuales cualquier cuando cuanto cuantos cuanta de debajo del demas demasiado dentro desde despues
detras donde durante e el ella ellas ellos en encima entonces entre era eran eres es esa esas ese eso
esos esta estas este esto estos etc fuera ha han has hasta hay he hola igual incluso junto juntos la
las le lejos les lo los luego mal mas me mejor menos mi mis mientras mio mismo misma mismos mucho
mucha muchos muchas muy nada nadie ni ningun ninguna ninguno no nos nosotros nuestra nuestro nuestras
nuestros nunca o ojala os otra otras otro otros para parte partes peor pero poco poca pocos pocas por
porque primero primera pronto pues que quien quienes quiza quizas se segun segundo segunda ser si
siempre sin sino sobre solo sola su sus tal tambien tampoco tan tanto te tercero todavia todo toda
todos todas tu tus ultimo ultima ultimos un una unas uno unos usted ustedes varios varias y ya yo
abrir acabar aceptar acordar agregar ahora anadir anotar aprender arreglar avisar ayudar buscar busco
cambiar cambio cambios cerrar comenzar comprar compra compras comprado comprobar conseguir contar
continuar creo creer cuenta cuentas cuestion dar dame debe debemos deben deber debo decidir decir
dejar dice dicen dijo dijeron ejemplo empezar encontrar entender entregar entrega enviar envia envie
envio enviado escribir esperar estamos estan estar estaba estoy estuvo falta faltan fue fueron gracias
gusta gustaria haber habia habla hablar hace hacen hacer haciendo hago hecho hizo importante intentar
ir iba vamos van vas voy llamar llamada llamado llega llegar lleva llevar mandar manera forma mirar
mover mostrar necesario necesita necesitamos necesitan necesitar necesito necesitan ofrecer olvidar
organizar pagar pago pagos pasar pasa paso pasos pedir pedido pendiente pendientes pensar perder
poder podemos podria poner ponerse posible preguntar pregunta preguntas preparar probar prueba pruebas
puede puedo pueden quedar queda quedan querer quiere quiero quieren quisiera realizar recibir recordar
recuerda recuerdo relacionado relacionada relacionados respuesta resolver revisar revision saber sabe
sacar sale salir seguir sigue siguiente siguientes seria sera siendo somos son soy subir tener tenemos
tengo tenia tiene tienen termina terminar terminado termine tipo tomar trabajar trabajo trabajos traer
trata tratar usar uso utilizar va venir viene ver verificar viendo vez veces volver
ano anos dia dias hora horas hoy manana mediodia mes meses minuto minutos momento noche rato semana
semanas segundo segundos siglo tarde temprano tiempo fecha fechas proximo proxima pasado pasada
lunes martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio agosto
septiembre setiembre octubre noviembre diciembre
cero dos tres cuatro cinco seis siete ocho nueve diez once doce quince veinte treinta cuarenta
cincuenta cien ciento mil millon millones mitad doble par numero numeros cantidad total
metro metros centimetro centimetros milimetro milimetros kilometro kilometros gramo gramos kilo kilos
kilogramo litro litros grado grados peso pesos dolar dolares euro euros precio valor costo
grande grandes gran pequeno pequena pequenos largo larga corto corta alto alta bajo baja nuevo nueva
nuevos nuevas viejo vieja facil dificil rapido rapida lento listo lista listas derecha derecho
izquierda izquierdo arriba abajo adelante
actividad actividades asunto casa caso casos cita citas cliente clientes cobro color colores correo
decision decisiones desarrollo diseno documento documentos equipo equipos empresa error errores estado
etapa fase final gente grupo idea ideas informacion informe inicio invitar lanzamiento lugar lugares
material materiales mensaje mensajes meta mision modelo nivel nombre nota notas objetivo objetivos
oficina orden persona personas plan planes problema problemas proceso producto programa proyecto
proyectos punto puntos razon reunion reuniones resultado resultados servicio sistema situacion tarea
tareas tema temas trato version vida
an and any are as at be been being but by can could did do does doing done for from had has have
having he her here hers him his how i if in into is it its just me my no nor not of off on once one
only or our ours out over own same she should so some such than that the their theirs them then there
these they this those through to too under until up us very was we were what when where which while
who whom why will with would you your yours about above across after again against all almost alone
along already also always am among another anybody anyone anything around away back because become
before behind below beside besides best better between both cannot certain clear clearly down during
each either else enough even ever every everyone everything few finally first further good great
however inside instead last later latest least less like likely little lot many may maybe might mine
more most much must near need needed needs neither never new next nice nobody none nothing now often
old other others otherwise outside perhaps please possible quite rather ready really right left second
several shall since someone something sometimes soon still sure thank thanks third though thing things
thus today together tomorrow tonight toward unless upon usually via well whatever whether whole
whose within without yes yesterday yet
add added agree allow answer arrive ask asked asks become begin bring bought build builds building
built buy buying call called calls came change changed changes check checked choose close come comes
coming continue create created cut decide decided deliver discuss end ends explain fail feel felt find
finish finished fix follow forget found gave get gets getting give given go goes going gone got happen
hear held help hold hope invite keep kept know known launch learn leave let look looking looks lose made
make makes making mean meet mention move moved open order ordered organise organize paid pay paying
pick plan planned planning prefer prepare put read receive related remember remind reply
request require review reviewed run running said save saw say says schedule see seem seen sell send
sending sent set share show shows sign speak start started stay stop suggest take taken takes taking
talk talked tell test tested think thought told took tried try trying turn understand update updated
use used useful uses using visit wait waiting walk want wanted wants went work worked working works write
writing written wrote
afternoon date day days evening hour hours minute minutes moment month months morning night noon time
times week weekend weeks year years monday tuesday wednesday thursday friday saturday sunday january
february march april june july august september october november december
zero two three four five six seven eight nine ten eleven twelve fifteen twenty thirty forty fifty
hundred thousand million half double couple number numbers amount total
metre metres meter meters centimetre centimeter centimeters millimetre millimeter millimeters
kilometre kilometer inch inches gram grams kilogram litre liter degree degrees dollar dollars price
cost costs value
big bigger large larger small smaller long short high low easy hard fast quick quickly slow early
late full empty different similar important current main simple
activity appointment area bill case cases client clients colour color company customer deadline
decision decisions delivery design detail details development document documents email error errors
example goal goals group home house idea ideas information invoice issue issues item items job kind
level line list lists meeting meetings member members message messages mission model name names note
notes objective office part parts payment payments people person phase phone place places point points
problem problems process product program progress project projects question questions reason report
result results service shipping side stage state status step steps story system task tasks team teams
thing topic topics type version way ways word words world
`;

/** The words themselves, unaccented and lower case. Exported for the module that stems them. */
export const COMMON_WORDS: readonly string[] = [...new Set(LIST.trim().split(/\s+/))];
