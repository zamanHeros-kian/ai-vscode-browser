name = input("please enter your name: ")
if name == "zaman":
    print("what are you doing ")
else:
   print ("Who are you")

print(name)


#name = input("Please enter your name: ")

#if name == "zaman":
 #   print("What are you doing?")
#else:
 #   print("Who are you?")

#print(name)

name1 = input ("pleae enter you name: ")
age = int(input("please enter your age: "))
age += 1
print(f"helo {name1}")
print(age)

name = input ("please enter your name: ")
if name =="zaman":
    print("what are you doing? ")
elif name == "king":
    print("where did zaman go?")
else:
    print("who are you?")

name= input ("please enter your name: ")
name2 = input("please enter your name too: ")
if name == name:
    print ("why are we talking about the same guy")
elif name != name2:
    print("now we have a gropu of people here")
else:
    print("where did every one go")"


name = input("Please enter your name: ")

name2 = input("Please enter your name too: ")

if name == name2:
    print("Why are we talking about the same guy")

elif name != name2:
    print("Now we have a group of people here")
else:
    print()


students = 25
if not students !=25 :
    print(" the required limit of admisison is not according to what we have in mind ")
else:
    print("requried limit of admission is complete")
name =input("pleae enter your name: ")

if name in {"zaman","haider","kng","john"}:
  print("What are you doing? ")
else:
  print("Who are you?")
print(f"master {name}")

while 1==1:
    print("this is goofy so avoid it") you can use input function in while loop tooo
age = input ("please enter your age: ")

while age == age:
    print ("you are a child")to get out of this loop we are going to write the upper age input again but this time nunder the while condition
age = input("please enter your age: ")
while age ==age:
    age = input("please enter your age: ")
    print("you are good to go")so this breaks the while loop by adding the input conditons again but under while loop


for i in range(1,10):
    print(i)


import time
for i in reversed(range(1,10)):
    time.sleep(1)

    print(i)
print("happy birthday")





#noe going to use other for loop functions to see if I have knowledge to use them 
sorted#what it does is make the things in top to bottom means the first valuse we wrote in (),{,},[] comes first as the out put of code bleow gives

for i in sorted (range(1,101)):
    print(i)

reversed#so it is the reverse of sorted the first value we write wil comes in last like the output of code bleow gives

for i in reversed (range(1,101)):
    print(i)

#tuple
so we are using tuple this entire time for the range function but we can also write it without range
but the things written in tupple cannot be changed
names = ("zamans", 'haider','king')
for name in (names):
    print(name)

lists = ["orange","banana","homework"]
for list in reversed(lists):
    print(list)



sets = {1,2,4,5,5,656,57,67,68,7}

for set in sets:
    
    print((set))
name = "zaman haider"

for i in name :
    print(i, end= " ")







print("zaman haider")
print("zaman's cat id cute ")


variables 
str,int, float, bool

name = "zamna is not good "
era = 2026
CarbonInAtmosphere = 0.03
IsEraSafe = False

print(IsEraSafe)


#arithemtics -, /,*,+ % 






x = 55+6
print(x)

x = 565-565
print(x)


x =464/66
print(x)


x = 313*646
print(x)


x =544%5
print(x)

agumented operators
+= -= /= *= %= 


x = 41
x+= 1
print (x)


x = 41
x-= 1
print (x)

x =41
x*= 2
print (x)


x = 41
x%= 5
print (x)


Tyoe casting
conversion of one data tpye into another 


name = 25
name = str(name)
print(type(name))

to check the type of our out put
print(type(name))

age = 23
age = float(age)
print(age)

percentage = 58.25
percentage = int(percentage)
print(f"{percentage}%")

name = "zaman Haider "
name += str(
     54)
print(name)
type casting in bool is kind of interseting because anything but empty space is true like

name = " zamna haiefs"
name = bool(name)
print(name)

name = {}
name = bool (name)
print(name)


input from the user in terminal

name = input("please enter your name: ")
print(name)


name = input("please enter your name: ")
print(f"Hello {name} what are doing today")

type casting in input there are two to three ways todo it


age = int(input("please enter your age:  "))
age += (1)
print(age)


age = int(input("please enter your age:  "))
age+=1
print(age)


igf/elif and else statements 
these are done by using compariison and logical operators and most of he time are boolean valueslike

name = "zaman haider"
if name == name:
    print(f"hello {name} what are you doing right now")
else:
    print("who are you ")



name = "zaman Haider"
if name == name:
    print(f"hello {name} what are you trying to do here!")
elif name== "king khan":
    print("hello king what areyou doing")
else:
    print("who and how are you")



names = input("please enter your name : ")
if names in {"zaman", "Haider","king", "khan"} :
    print(f"hello {names} what are you trying to do here!")
else:
    print(f"hello {names}  what are you doing")

    logical operators and or not

    these are fpr conditions
    or if one condition is true
    and when nboth conditions are true 
    not inverse or reverses the true to false and false to true


students =24
if students >2:
    print (" the limit of the admission seats has been reached")
elif students <25:
    print("the students seats are still vacant ")
else:
    print("I haven't check the seats right now")



students =int(input("pleae enter the student seat number: "))
if students > 25:
    print (" the limit of the admission seats has been reached")
elif students ==2:
    print("the students seats are still vacant ")
else:
    print("I haven't check the seats right now")


name = input ("please enter your name: ")
while name == name :
    input ("please enter your name: ")
    print(name)



age = input("please enter your age: ")
while age ==age:
    age = input("please enter your age: ")
    print("you are good to go")

    
for loop
it runs only for sepecific times are requried by the user

range = [2, 3,43,4,54,5 ,5,65,65,7,67,6,8,435,2354,35,46,57,679,24,234,2353,54,568]
for i in sorted (range):
    print(i)




range = [2, 3,43,4,54,5 ,5,65,65,7,67,6,8,435,2354,35,46,57,679,24,234,2353,54,568]
for i in reversed (range):
    print(i)








name = "zaman Haider"
for letter in name:
    print(letter )



# one of the most basic funtion of the  python is print 
print ("hello world")

print("Hello Zaman where is the car of your's")

# varaibles are like the containers that store the value user puts in them for temporary time period there are many types
# strings(str), integer(int), bool(boolean), float(float) etc
name = "zaman haider"
age = 2026-2004
hieght = 5.5
is_gender_male = True
print(name, age, hieght, is_gender_male) #or
print(name)
print(age)
print(is_gender_male)
print(hieght)

#to performe math function we use arithmetic operation in python lik / * - + % etc
x = 78-98
print(x)
y = 888+88
print(y)
z = 582/85
print(z)
a = 98*36
print(a)
w = 696%9
print(w)

#agumented operators are another form of arithmetic system that uses -= += /= *= %= etc to get the desired values like
x = 78
x +=2
print(x)
y = 87 
y-=4
print(y)
z = 88
z/=8
print(z)
w = 58 
w *= 5
print(w)
a = 225 
a %= 7
print(a)

# type casting as for knowledge we cannot perform arithmetic opertaion on different kind of data types or variables like str int float or bool 
# and for this purpose if yuo want to use arithmetic on different data types you can do that but by type casting in this way
# first of all str can't be changed into any other data type but other can be turned into str
name = "string is not changable data type"
name = int(name)
print(name)

name1 = "string is not changable data type"
name1 = float(name1)
print(name1)

# for bool it is kind of interseting because for type casting into bool the "",(),{}, ,[] are false but if there is something in these brackets 
# even something any number character or anything then it would be true  
name2 = "string is not changable data type"
name2 = bool(name2)
print(name2)

name3 = "",{},[],()
name3 = bool(name3)
print(name3)

#but other things like int, floats can be changed into strings like
age = 34
age = str(age)
print(age)

my_hieght = 5.5
my_hieght = str(my_hieght)
print(my_hieght)


# user input in the terminal you can accept user input via terminal very easily just by using input function like
name = input("please enter your name: ")
print(f"hello {name} what are you learning today")

# the f"" it means formate under this you can add strings to the variabel you want as is shown above

age = input(" please enter your age: ")
print(age)

# we can also add two of the previous variables with one print and also use f"" like
print(f"Hello {name} are trying to learn python but your age is {age} which is not suitable for that")

# we can also type cast the user input by using both the input plus type casting funsiotns
# first let's see how to addition
# as said before you can't to math operation with strings so we are gonna do this
age = input("please enter your birthyear: ")
age = int(age)
print(age)

# so the code is written above but we don't know if the data type is really changes or not 
# and for that purpose we can use type( varaible ) function directly under print like

print(type(age)) 
#as you can see the data type has been changed from string to integer

# Now gonna use arithmetic function with both type casting and input 
BirthYear  = input("pleae enter your birthyear: ")
CurrentYear = 2026
RealAge =  - CurrentYear - birthyear
print(RealAge)
 # with this code you might be able to know that what I said earlier that str can't be changed into another data type and also it cannot be
 #mathematically operated without type casting there are two ways to write that like

BirthYear  = input("pleae enter your birthyear: ")
CurrentYear = 2026
RealAge =  (CurrentYear) - int(BirthYear)
print(RealAge)

# another way is to directly write the type cast function with the input like this is type casting with input function
BirthYear  = int(input("pleae enter your birthyear: "))
CurrentYear = 2026
RealAge = - CurrentYear - BirthYear 
print(RealAge)

#now we are gonna learn about if/elif and else statement in order to understand the concept take these as boolean yes the rue and false
#because if the statement or condtion is true we are going to get one answer and if it is not true/false then the answer will differ like
#but in these statements we use logical operators and comparision operators that are
#logical and are not and works only if both conditions are true, or when even one condition is true and not changes the answer from true to false and false ot true
 # comparison operators are ==(equal to), !=(not equal to), <(less than), >(greater than), <=(less and equal), >=(greater and qual)


name = "zaman"
if name == name:
    print(f"Hello {name}! ")
else:
    print("please enter your name")



name1 = "zaman"
if name1 != name1:
    print(f"Hello {name1}! ")
else:
    print("please enter your name")


# now gonna use other comparison operators 
number_one = 55
number_two = 11
if number_one > number_two:
    print("please increase the vlaue of number two")
else:
    print(" the number system is in good health")


number_o = 55
number_t = 11
if number_o < number_t:
    print("please increase the vlaue of number two")
else:
    print("the number system is in good health")

# and for these two comparision operators <= >= the anser will be same as the answers of the their first respective symbols

# now it is the time for logical operators and or not
nam = "transparent"
nam2 = "ID10T"
if nam >= "" and nam2 != "":
    print("both of the statements are working perfectly")
else:
    print("I don't know what is causing the errors")

#if you are wondering how the answer is correct and error free then go back to first type csting and see what I said that 
#for boolean type casting evry closed bracket with out anything inside it is false and in first we said the nam is greater because it has str
# and nam2 is not equal to because it also has string in it 

#or operator
nam = "transparent"
nam2 = "ID10T"
if nam >= "" or nam2 != "":
    print("both of the statements are working perfectly")
else:
    print("I don't know what is causing the errors")

#not operator
# for not operator you are to write only one variable and not should come before the variable itself as given bleow 
nam = "transparent"
nam2 = "ID10T"
if not nam == "" :
    print("both of the statements are working perfectly")
else:
    print("I don't know what is causing the errors")

# how to do input funciton with comparision operators in if/elif and else

thing = input("please what do you like: ")
thing2 = input("tell me are you okay: ")
thing3 = input("why are you here?: ")
# I am going to write integer as input for above given variables 
if thing == thing2:
    print("you can't do two things at same time")
elif thing >= thing2:
    print("so you are doing one thing at a time")
elif thing == thing3:
    print("its good to see you")
else:
    print("this else statement is useless because our if and elif conditions are only thing we need bu" \
    "without else if else statements doesn't work ")
# the logical work the same way too

# while loop this is the process of repetion of block of codes only if the conditions are true and it doesn't stop untill we do it ourself
# in this we can also use both the comparision and logiacal ooperators
# = 12
#while i == 9:
    #print("what are you trying to do ")
# as the condtion is true it won't stop running
# to print numbers in line that some people tried to shame me for is
i =1
while i <= 20:
    print("what are oyyu")
    i+=1

# or



i =1
while i <= 20:
    print(i)
    i+=1

# but the people who tried to shame me does they know this that when you add - it work same as the simple while loop 
i =1
while i <= 20:
    print("what are oyyu")
    i-=1
# recieving input from the user via terminal in while loop
name = input("please enter your name: ")
name1 = input("please enter your name too: ")
while name == "zaman" and name1 == "haider":
    print("you were correct it does work ")

#now if you want tpo break the while loop it is possible to do but what you have to do is copy the variables and paste them directly under 
#while loop before print function lik this 

#what this will do is ask you to put the input again but if you stop it 
name = input("please enter your name: ")
name1 = input("please enter your name too: ")
while name == "zaman" and name1 == "haider":
    name = input("please enter your name: ")
    name1 = input("please enter your name too: ")
    print("you were correct it does work ")

#this is while loop in both comparion and logical operators and again for not only write one variable 


name = input("please enter your name: ")
name1 = input("please enter your name too: ")
while not name == "zaman" :
    name = input("please enter your name: ")
    name1 = input("please enter your name too: ")
    print("you were correct it does work ")

#next is for loop it is also like while loop but the difference is it doesn't infinitaly but for a sepcific number of times as the user want
#this can use logical comparision and lists{}, sets[] and tuple()
# the simplest for loop code is 
for i in range(10):
    print(i)

# you can use different but simple functions in for loop like 
name = "please enter your name"
for letter in name:
    print(letter)

# and to want the answer in one row than 

name = "please enter your name"
for letter in name:
    print(letter, end = " ")


#before going to any other module or functions we are going to learn a little bit more about for loop's first funtion
for i in range(10):
    print(i)
# in this if you want the number to start from your desired position like I want my first number to be 4 instead of 1 

for i in range(4,10):
    print(i)
# or if I want to the numbers that are the multiple of 2 to not show in the result I will add a third number that would mean that we don't
# want the number multiple of that
for i in range(1,10,2):
    print(i)
# it's easy that way you can combine multiple python funcitons liek sorted reversed etc
#but for this we are going to use lists{}
StudentGrades = {45,45,4,52,1,634684,234,348,843143,5484,341,3846,}
for grade in sorted(StudentGrades):
    print(grade)

#sorted means lower value to higher while reversed means higher value to lower but {} can't be used for reverse function because their
#position is random every time you run the code so we are going to use []

StudentGrades1 = [45,45,4,52,1,634684,234,348,843143,5484,341,3846,]
for grade1 in reversed(StudentGrades1):
    print(grade1)
































